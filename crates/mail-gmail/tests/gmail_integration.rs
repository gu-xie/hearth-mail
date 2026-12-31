use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{Duration as ChronoDuration, Utc};
use hearth_core::{
    Account, Database, EmailAddress, HearthError, InMemorySecretStore, LabelKind, MailProvider,
    MailProviderKind, NetworkLogPurpose, OpKind, OpStatus, Operation, ProviderErrorKind,
    SecretStore, UserInitiatedSend,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use hearth_mail_gmail::{
    base64_decode_lenient, base64url_encode_no_pad, calendar_token_secret_key,
    compute_pkce_challenge_s256, embedded_hearth_oauth_client, people_token_secret_key,
    token_has_any_people_scope, token_has_calendar_scopes, token_has_scope, token_secret_key,
    GmailConfig, GmailFetchFormat, GmailOAuthClient, GmailProvider, LegacyOAuthClientKind,
    OAuthTokens, QuotaClock, QuotaConfig, QuotaPriority, VirtualQuotaClock,
    APPROVED_GOOGLE_OAUTH_SCOPES, DIFFERENT_ACCOUNT_ERROR_MESSAGE, GMAIL_MODIFY_SCOPE,
    GOOGLE_CALENDAR_EVENTS_SCOPE, GOOGLE_CALENDAR_LIST_READONLY_SCOPE, GOOGLE_CALENDAR_SCOPES,
    GOOGLE_PEOPLE_CONTACTS_SCOPE, HEARTH_GMAIL_SCOPES, LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY,
    SENT_BACKFILL_DAYS, SENT_BACKFILL_MAX_THREADS,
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

type MockHeaderResponder =
    Arc<dyn Fn(&RecordedHttpRequest) -> (u16, Vec<(String, String)>, String) + Send + Sync + 'static>;

impl MockHttpServer {
    async fn start<F>(responder: F) -> Self
    where
        F: Fn(&RecordedHttpRequest) -> (u16, String) + Send + Sync + 'static,
    {
        Self::start_with_redirect(responder, None).await
    }

    async fn start_with_headers<F>(responder: F) -> Self
    where
        F: Fn(&RecordedHttpRequest) -> (u16, Vec<(String, String)>, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_clone = Arc::clone(&requests);
        let responder: MockHeaderResponder = Arc::new(responder);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let reqs_inner = Arc::clone(&reqs_clone);
                let resp_fn = Arc::clone(&responder);
                tokio::spawn(async move {
                    if let Some(req) = read_http_request(&mut stream).await {
                        let (status, extra_headers, body) = resp_fn(&req);
                        reqs_inner.lock().unwrap().push(req);
                        let reason = match status {
                            200 => "OK",
                            400 => "Bad Request",
                            401 => "Unauthorized",
                            403 => "Forbidden",
                            404 => "Not Found",
                            429 => "Too Many Requests",
                            500 => "Internal Server Error",
                            _ => "Status",
                        };
                        let has_ct = extra_headers
                            .iter()
                            .any(|(k, _)| k.eq_ignore_ascii_case("content-type"));
                        let mut hdrs = format!("HTTP/1.1 {status} {reason}\r\n");
                        if !has_ct {
                            hdrs.push_str("Content-Type: application/json\r\n");
                        }
                        for (k, v) in extra_headers {
                            hdrs.push_str(&format!("{k}: {v}\r\n"));
                        }
                        hdrs.push_str(&format!(
                            "Content-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        ));
                        let _ = stream.write_all(hdrs.as_bytes()).await;
                        let _ = stream.write_all(body.as_bytes()).await;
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
        client_kind: LegacyOAuthClientKind::Hearth,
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
        hearth_oauth_client: Some(GmailOAuthClient {
            client_id: "synthetic-client-id".to_string(),
            client_secret: None,
        }),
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
        hearth_oauth_client: Some(GmailOAuthClient {
            client_id: "synthetic-client-id".to_string(),
            client_secret: None,
        }),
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
        } else if req.method == "GET"
            && req.target.starts_with("/gmail/v1/users/me/threads/thr-1?")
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
        } else if req.method == "GET"
            && req.target.starts_with("/gmail/v1/users/me/threads/thr-2?")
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
        client_kind: LegacyOAuthClientKind::Hearth,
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
        hearth_oauth_client: Some(GmailOAuthClient {
            client_id: "synthetic-client-id".to_string(),
            client_secret: None,
        }),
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
    assert!(matches!(
        err,
        HearthError::ServiceUnavailable { status: 500, .. }
    ));
    assert!(err.is_transient());

    let logs = db.list_network_log(20).unwrap();
    assert!(logs
        .iter()
        .any(|e| e.status_code == Some(500) && e.error.as_deref() == Some("HTTP 500")));
}

#[tokio::test]
async fn official_client_ignores_legacy_keychain_client_and_fetches_profile_email() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            assert_eq!(
                params.get("client_id").map(String::as_str),
                Some("222222222222-officialclient.apps.googleusercontent.com")
            );
            assert_eq!(
                params.get("client_secret").map(String::as_str),
                Some("SYNTHETIC-official-secret")
            );
            (
                200,
                json!({
                    "access_token": "synthetic-access-token-kc",
                    "refresh_token": "synthetic-refresh-token-kc",
                    "expires_in": 3600,
                    "token_type": "Bearer",
                    "scope": GMAIL_MODIFY_SCOPE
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
    // A leftover legacy BYO OAuth client in Keychain must be ignored.
    secrets
        .set_secret(
            LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY,
            r#"{"client_id":"111111111111-legacybyo.apps.googleusercontent.com","client_secret":"SYNTHETIC-legacy-secret"}"#,
        )
        .unwrap();

    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        oauth_token_url: format!("{}/token", server.base_url),
        hearth_oauth_client: Some(GmailOAuthClient {
            client_id: "222222222222-officialclient.apps.googleusercontent.com".to_string(),
            client_secret: Some("SYNTHETIC-official-secret".to_string()),
        }),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets.clone(), db.clone());
    assert!(provider.oauth_client_status().hearth_oauth_available);

    let session = provider.start_oauth_flow().await.unwrap();
    assert!(session
        .authorize_url
        .contains("client_id=222222222222-officialclient.apps.googleusercontent.com"));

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
async fn start_oauth_flow_without_official_client_explains_unavailable() {
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            hearth_oauth_client: None,
            ..GmailConfig::default()
        },
        Arc::new(InMemorySecretStore::new()),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let err = provider.start_oauth_flow().await.err().unwrap().to_string();
    assert!(err.contains("not available"), "{err}");
    assert!(err.contains("app password"), "{err}");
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
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "synthetic-client-id".to_string(),
                client_secret: None,
            }),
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
            let id_part = rest.split('?').next().unwrap_or(rest);
            let idx: usize = id_part.parse().unwrap();
            assert!(
                req.target.contains("format=metadata"),
                "initial sync should use format=metadata for list views: {}",
                req.target
            );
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
            && req.target.starts_with("/gmail/v1/users/me/threads/thr-inbox?")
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
            && req.target.starts_with("/gmail/v1/users/me/threads/thr-promo?")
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
            && req.target.starts_with("/gmail/v1/users/me/threads/thr-gmail-spam?")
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
        client_kind: LegacyOAuthClientKind::Hearth,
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
        client_kind: LegacyOAuthClientKind::Hearth,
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
            && req
                .target
                .starts_with("/gmail/v1/users/me/threads/thr-multi")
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
            let slug = rest.split('?').next().unwrap_or(rest);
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

    // Verify ZERO per-message `/messages/` calls were made: only 1 threads.list + 6 threads.get
    // (plus the single /batch/gmail/v1 probe that falls back on 404 in this mock server).
    let reqs = server.requests();
    let non_batch_reqs: Vec<_> = reqs
        .iter()
        .filter(|r| !r.target.starts_with("/batch/"))
        .collect();
    assert_eq!(non_batch_reqs.len(), 7);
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
        .start_oauth_flow()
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

    // 1. State mismatch is rejected.
    let bad_state_session = provider.start_oauth_flow().await.unwrap();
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
    let err_session = provider.start_oauth_flow().await.unwrap();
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

    // 3. Successful Hearth PKCE flow requests exact 5 approved scopes
    // (gmail.modify + optional read-only contacts + optional calendar) when calendar OAuth is enabled,
    // and stores client_kind == Hearth.
    let session = provider.start_oauth_flow().await.unwrap();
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
            "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
            "https://www.googleapis.com/auth/calendar.events",
        ]
    );
    assert_eq!(query.get("scope").unwrap(), &HEARTH_GMAIL_SCOPES.join(" "));
    assert!(
        !requested_scopes.contains(&"https://www.googleapis.com/auth/contacts.other.readonly"),
        "Hearth OAuth must not request contacts.other.readonly"
    );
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
        .exchange_code("acc-hearth-1", &cb.code, &code_verifier, &cb.redirect_uri)
        .await
        .unwrap();
    assert_eq!(tokens.client_kind, LegacyOAuthClientKind::Hearth);
    assert_eq!(tokens.access_token, "synthetic-hearth-access");

    let persisted = hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-hearth-1").unwrap();
    assert_eq!(persisted.client_kind, LegacyOAuthClientKind::Hearth);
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
async fn refresh_uses_official_client_and_refuses_legacy_byo_without_network_call() {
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
            assert_eq!(
                params.get("refresh_token").map(String::as_str),
                Some("synthetic-refresh-hearth"),
                "legacy BYO refresh token must never be sent to the token endpoint"
            );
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
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());

    // Account 1: Official Hearth OAuth account.
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-hearth",
        &OAuthTokens {
            access_token: "synthetic-old-hearth-access".to_string(),
            refresh_token: Some("synthetic-refresh-hearth".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: Some(Utc::now() - ChronoDuration::minutes(10)),
            client_kind: LegacyOAuthClientKind::Hearth,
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

    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let refreshed_hearth = provider.refresh_access_token("acc-hearth").await.unwrap();
    assert_eq!(refreshed_hearth.access_token, "synthetic-new-hearth-access");
    assert_eq!(refreshed_hearth.client_kind, LegacyOAuthClientKind::Hearth);

    // Legacy BYO account is refused with AuthDeadToken and zero outbound requests.
    let byo_err = provider
        .refresh_access_token("acc-byo-legacy")
        .await
        .unwrap_err();
    assert!(
        matches!(byo_err, HearthError::AuthDeadToken { .. }),
        "expected AuthDeadToken for legacy BYO token, got {byo_err:?}"
    );
    assert_eq!(server.requests().len(), 1);

    // Persisted legacy token remains untouched on disk until reconnect.
    assert_eq!(
        hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-byo-legacy")
            .unwrap()
            .client_kind,
        LegacyOAuthClientKind::BringYourOwn
    );
}



fn parse_batch_sub_requests(raw_body: &str) -> Vec<(String, String)> {
    let mut items = Vec::new();
    let mut current_cid: Option<String> = None;
    for line in raw_body.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("Content-ID:")
            .or_else(|| trimmed.strip_prefix("content-id:"))
        {
            let cid = rest
                .trim()
                .trim_start_matches('<')
                .trim_end_matches('>')
                .to_string();
            current_cid = Some(cid);
        } else if let Some(rest) = trimmed.strip_prefix("GET ") {
            if let Some(target) = rest.split_whitespace().next() {
                let cid = current_cid
                    .take()
                    .unwrap_or_else(|| format!("item-{}", items.len()));
                items.push((cid, target.to_string()));
            }
        }
    }
    items
}

fn format_batch_multipart_response(parts: &[(String, u16, Option<u64>, String)]) -> (String, String) {
    let boundary = "mock_gmail_batch_resp";
    let mut out = String::new();
    for (cid, status, retry_after, body) in parts {
        let reason = match status {
            200 => "OK",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            429 => "Too Many Requests",
            _ => "Status",
        };
        out.push_str(&format!(
            "--{boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-{cid}>\r\n\r\nHTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\n"
        ));
        if let Some(secs) = retry_after {
            out.push_str(&format!("Retry-After: {secs}\r\n"));
        }
        out.push_str(&format!("\r\n{body}\r\n"));
    }
    out.push_str(&format!("--{boundary}--\r\n"));
    (format!("multipart/mixed; boundary={boundary}"), out)
}

#[tokio::test]
async fn quota_403_and_429_backoff_timing_shared_cooldown_and_network_log_throttled() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_srv = Arc::clone(&attempts);

    let server = MockHttpServer::start_with_headers(move |req| {
        if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            let n = attempts_srv.fetch_add(1, Ordering::SeqCst);
            match n {
                // Attempt 0: Gmail 403 userRateLimitExceeded (no Retry-After -> ~1s backoff)
                0 => (
                    403,
                    vec![],
                    json!({
                        "error": {
                            "code": 403,
                            "message": "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user'",
                            "errors": [{ "reason": "userRateLimitExceeded" }]
                        }
                    })
                    .to_string(),
                ),
                // Attempt 1: HTTP 429 with explicit Retry-After: 5 (must be honored > 2s exp backoff)
                1 => (
                    429,
                    vec![("Retry-After".to_string(), "5".to_string())],
                    json!({
                        "error": {
                            "code": 429,
                            "message": "Too many requests",
                            "errors": [{ "reason": "rateLimitExceeded" }]
                        }
                    })
                    .to_string(),
                ),
                // Attempt 2: HTTP 403 rateLimitExceeded (no Retry-After -> ~4s exp backoff)
                2 => (
                    403,
                    vec![],
                    json!({
                        "error": {
                            "code": 403,
                            "message": "Rate limit exceeded",
                            "errors": [{ "reason": "rateLimitExceeded" }]
                        }
                    })
                    .to_string(),
                ),
                // Attempt 3: succeeds cleanly
                _ => (
                    200,
                    vec![],
                    json!({ "emailAddress": "alex@example.com", "historyId": "4444" }).to_string(),
                ),
            }
        } else {
            (404, vec![], json!({ "error": { "message": "not found" } }).to_string())
        }
    })
    .await;

    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-token");

    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            rate_limit_max_retries: 6,
            rate_limit_base_backoff: Duration::from_secs(1),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            db.clone(),
        )),
        Arc::clone(&clock) as Arc<dyn QuotaClock>,
    );

    let email = provider
        .fetch_account_email(&sample_account(None))
        .await
        .unwrap();
    assert_eq!(email.as_deref(), Some("alex@example.com"));
    assert_eq!(attempts.load(Ordering::SeqCst), 4);

    // Verify exact backoff ladder with Retry-After honored: 1s, 5s (Retry-After), 4s.
    let sleeps = clock.recorded_sleeps();
    assert!(
        sleeps.contains(&Duration::from_secs(1)),
        "expected 1s backoff sleep, got {sleeps:?}"
    );
    assert!(
        sleeps.contains(&Duration::from_secs(5)),
        "expected Retry-After 5s sleep, got {sleeps:?}"
    );
    assert!(
        sleeps.contains(&Duration::from_secs(4)),
        "expected 4s backoff sleep, got {sleeps:?}"
    );
    assert_eq!(clock.elapsed(), Duration::from_secs(10));

    // Verify "What Left My Mac" network_log records throttled=true & retry_attempt cleanly.
    let logs = db.list_network_log(20).unwrap();
    assert_eq!(logs.len(), 4);
    let throttled_count = logs.iter().filter(|e| e.throttled).count();
    assert_eq!(throttled_count, 3);
    assert!(logs.iter().any(|e| e.retry_attempt == Some(1) && e.throttled));
    assert!(logs.iter().any(|e| e.retry_attempt == Some(2) && e.throttled));
    assert!(logs
        .iter()
        .any(|e| e.retry_attempt == Some(3) && !e.throttled && e.status_code == Some(200)));
}

#[tokio::test]
async fn batch_endpoint_retries_only_rate_limited_sub_items_without_refetching_succeeded() {
    let fetched_counts: Arc<Mutex<HashMap<String, usize>>> = Arc::new(Mutex::new(HashMap::new()));
    let fetched_srv = Arc::clone(&fetched_counts);
    let batch_calls = Arc::new(AtomicUsize::new(0));
    let batch_calls_srv = Arc::clone(&batch_calls);

    let server = MockHttpServer::start_with_headers(move |req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            let threads: Vec<Value> = (0..5)
                .map(|i| json!({ "id": format!("thr-b-{i}"), "historyId": format!("{}", 5000 + i) }))
                .collect();
            (200, vec![], json!({ "threads": threads }).to_string())
        } else if req.method == "POST" && req.target == "/batch/gmail/v1" {
            let call_num = batch_calls_srv.fetch_add(1, Ordering::SeqCst);
            let sub_reqs = parse_batch_sub_requests(&req.body);
            let mut parts = Vec::new();
            let mut counts = fetched_srv.lock().unwrap();

            for (cid, path) in sub_reqs {
                assert!(
                    path.contains("format=metadata"),
                    "batch initial sync must request format=metadata: {path}"
                );
                let tid = path
                    .strip_prefix("/gmail/v1/users/me/threads/")
                    .and_then(|s| s.split('?').next())
                    .unwrap()
                    .to_string();
                *counts.entry(tid.clone()).or_insert(0) += 1;

                // On first batch call, threads 3 and 4 hit 403 quota; 0, 1, 2 succeed.
                if call_num == 0 && (tid == "thr-b-3" || tid == "thr-b-4") {
                    parts.push((
                        cid,
                        403,
                        Some(2),
                        json!({
                            "error": {
                                "code": 403,
                                "message": "Quota exceeded: Units per minute per user",
                                "errors": [{ "reason": "userRateLimitExceeded" }]
                            }
                        })
                        .to_string(),
                    ));
                } else {
                    parts.push((
                        cid,
                        200,
                        None,
                        json!({
                            "id": tid,
                            "historyId": "5010",
                            "messages": [{
                                "id": format!("msg-{tid}"),
                                "threadId": tid,
                                "labelIds": ["INBOX"],
                                "snippet": "Batch metadata snippet",
                                "internalDate": "1734179400000",
                                "payload": {
                                    "headers": [
                                        { "name": "From", "value": "Alex <alex@example.com>" },
                                        { "name": "Subject", "value": format!("Subject {tid}") }
                                    ]
                                }
                            }]
                        })
                        .to_string(),
                    ));
                }
            }
            let (ct, body) = format_batch_multipart_response(&parts);
            (200, vec![("Content-Type".to_string(), ct)], body)
        } else {
            (404, vec![], json!({ "error": { "message": "not found" } }).to_string())
        }
    })
    .await;

    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-batch-token");
    let log_sink = Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new());

    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            initial_sync_batch_size: 10,
            batch_max_requests: 20,
            spam_sync_max_threads: 0,
            ..Default::default()
        },
        secrets,
        Arc::clone(&log_sink) as Arc<dyn hearth_mail_gmail::GmailNetworkLogSink>,
        Arc::clone(&clock) as Arc<dyn QuotaClock>,
    );

    let details = provider.sync_detailed(&sample_account(None)).await.unwrap();
    assert_eq!(details.fetched_threads.len(), 5);
    assert_eq!(batch_calls.load(Ordering::SeqCst), 2);
    // Threads 0, 1, 2 were fetched ONCE; only 3 & 4 were retried in batch #2.
    let counts = fetched_counts.lock().unwrap();
    assert_eq!(counts.get("thr-b-0"), Some(&1));
    assert_eq!(counts.get("thr-b-1"), Some(&1));
    assert_eq!(counts.get("thr-b-2"), Some(&1));
    assert_eq!(counts.get("thr-b-3"), Some(&2));
    assert_eq!(counts.get("thr-b-4"), Some(&2));
    // Order preserved newest-first.
    let subjects: Vec<String> = details
        .fetched_threads
        .iter()
        .map(|t| t.thread.subject.clone())
        .collect();
    assert_eq!(
        subjects,
        vec![
            "Subject thr-b-0",
            "Subject thr-b-1",
            "Subject thr-b-2",
            "Subject thr-b-3",
            "Subject thr-b-4",
        ]
    );

    // Partial-batch 403 throttling & retry attempt must be visible in What Left My Mac.
    let logs = log_sink.entries();
    assert!(
        logs.iter()
            .any(|e| e.throttled && e.path == "/batch/gmail/v1" && e.status_code == Some(403)),
        "expected throttled=true batch log entry, got {logs:?}"
    );
    assert!(
        logs.iter().any(|e| {
            e.throttled
                && e.error
                    .as_deref()
                    .is_some_and(|m| m.contains("[userRateLimitExceeded]"))
        }),
        "expected sanitized Gmail reason in throttled batch log entry, got {logs:?}"
    );
    assert!(
        logs.iter().any(|e| {
            e.retry_attempt == Some(1) && e.path == "/batch/gmail/v1" && e.status_code == Some(200)
        }),
        "expected retry_attempt=Some(1) on retried batch request, got {logs:?}"
    );
}

#[tokio::test]
async fn batch_endpoint_shrinks_and_splits_on_concurrency_403_until_all_items_succeed() {
    let batch_sizes: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
    let batch_sizes_srv = Arc::clone(&batch_sizes);

    let server = MockHttpServer::start_with_headers(move |req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            let threads: Vec<Value> = (0..8)
                .map(|i| json!({ "id": format!("thr-s-{i}"), "historyId": format!("{}", 6000 + i) }))
                .collect();
            (200, vec![], json!({ "threads": threads }).to_string())
        } else if req.method == "POST" && req.target == "/batch/gmail/v1" {
            let sub_reqs = parse_batch_sub_requests(&req.body);
            let len = sub_reqs.len();
            batch_sizes_srv.lock().unwrap().push(len);
            let mut parts = Vec::new();
            for (cid, path) in sub_reqs {
                let tid = path
                    .strip_prefix("/gmail/v1/users/me/threads/")
                    .and_then(|s| s.split('?').next())
                    .unwrap()
                    .to_string();
                // Simulate Gmail rejecting any batch larger than 2 parallel threads.get calls.
                if len > 2 {
                    parts.push((
                        cid,
                        403,
                        None,
                        json!({
                            "error": {
                                "code": 403,
                                "message": "Too many concurrent requests for user."
                            }
                        })
                        .to_string(),
                    ));
                } else {
                    parts.push((
                        cid,
                        200,
                        None,
                        json!({
                            "id": tid,
                            "historyId": "6010",
                            "messages": [{
                                "id": format!("msg-{tid}"),
                                "threadId": tid,
                                "labelIds": ["INBOX"],
                                "snippet": "Split batch snippet",
                                "internalDate": "1734179400000",
                                "payload": {
                                    "headers": [
                                        { "name": "From", "value": "Alex <alex@example.com>" },
                                        { "name": "Subject", "value": format!("Subject {tid}") }
                                    ]
                                }
                            }]
                        })
                        .to_string(),
                    ));
                }
            }
            let (ct, body) = format_batch_multipart_response(&parts);
            (200, vec![("Content-Type".to_string(), ct)], body)
        } else {
            (404, vec![], json!({ "error": { "message": "not found" } }).to_string())
        }
    })
    .await;

    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-split-token");
    let log_sink = Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new());

    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            initial_sync_batch_size: 8,
            batch_max_requests: 8,
            spam_sync_max_threads: 0,
            ..Default::default()
        },
        secrets,
        Arc::clone(&log_sink) as Arc<dyn hearth_mail_gmail::GmailNetworkLogSink>,
        Arc::clone(&clock) as Arc<dyn QuotaClock>,
    );

    let details = provider.sync_detailed(&sample_account(None)).await.unwrap();
    assert_eq!(details.fetched_threads.len(), 8);
    let sizes = batch_sizes.lock().unwrap().clone();
    assert_eq!(
        sizes,
        vec![8, 4, 2, 2, 2, 2],
        "expected AIMD halving 8 -> 4 -> 2 and splitting the rest into batches of 2"
    );
    assert!(log_sink.entries().iter().any(|e| {
        e.throttled
            && e.error
                .as_deref()
                .is_some_and(|m| m.contains("[tooManyConcurrentRequests]"))
    }));
}

#[tokio::test]
async fn incremental_sync_checkpoints_cursor_and_uses_metadata_on_bulk_catchup() {
    let fetched_ids: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let fetched_srv = Arc::clone(&fetched_ids);
    let saw_full = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_full_srv = Arc::clone(&saw_full);
    let fail_slice_two = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let fail_srv = Arc::clone(&fail_slice_two);

    let server = MockHttpServer::start_with_headers(move |req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/history?") {
            let start = req
                .target
                .split("startHistoryId=")
                .nth(1)
                .and_then(|s| s.split('&').next())
                .unwrap_or("100")
                .parse::<u64>()
                .unwrap_or(100);
            let all_records: Vec<Value> = (1..=6u64)
                .filter(|&i| 100 + i > start)
                .map(|i| {
                    json!({
                        "id": format!("{}", 100 + i),
                        "messagesAdded": [{
                            "message": { "id": format!("m-{i}"), "threadId": format!("thr-c-{i}") }
                        }]
                    })
                })
                .collect();
            (
                200,
                vec![],
                json!({ "history": all_records, "historyId": "110" }).to_string(),
            )
        } else if req.method == "POST" && req.target == "/batch/gmail/v1" {
            let sub_reqs = parse_batch_sub_requests(&req.body);
            let mut parts = Vec::new();
            for (cid, path) in sub_reqs {
                if path.contains("format=full") {
                    saw_full_srv.store(true, Ordering::SeqCst);
                }
                let tid = path
                    .strip_prefix("/gmail/v1/users/me/threads/")
                    .and_then(|s| s.split('?').next())
                    .unwrap()
                    .to_string();
                if fail_srv.load(Ordering::SeqCst) && (tid == "thr-c-3" || tid == "thr-c-4") {
                    parts.push((
                        cid,
                        403,
                        None,
                        json!({
                            "error": {
                                "code": 403,
                                "errors": [{ "reason": "userRateLimitExceeded" }]
                            }
                        })
                        .to_string(),
                    ));
                } else {
                    fetched_srv.lock().unwrap().push(tid.clone());
                    parts.push((
                        cid,
                        200,
                        None,
                        json!({
                            "id": tid,
                            "historyId": "106",
                            "messages": [{
                                "id": format!("msg-{tid}"),
                                "threadId": tid,
                                "labelIds": ["INBOX"],
                                "snippet": "Catchup",
                                "internalDate": "1734179400000",
                                "payload": {
                                    "headers": [
                                        { "name": "From", "value": "Alex <alex@example.com>" },
                                        { "name": "Subject", "value": format!("Subject {tid}") }
                                    ]
                                }
                            }]
                        })
                        .to_string(),
                    ));
                }
            }
            let (ct, body) = format_batch_multipart_response(&parts);
            (200, vec![("Content-Type".to_string(), ct)], body)
        } else if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads/") {
            if req.target.contains("format=full") {
                saw_full_srv.store(true, Ordering::SeqCst);
            }
            let tid = req
                .target
                .strip_prefix("/gmail/v1/users/me/threads/")
                .and_then(|s| s.split('?').next())
                .unwrap()
                .to_string();
            fetched_srv.lock().unwrap().push(tid.clone());
            (
                200,
                vec![],
                json!({
                    "id": tid,
                    "historyId": "106",
                    "messages": [{
                        "id": format!("msg-{tid}"),
                        "threadId": tid,
                        "labelIds": ["INBOX"],
                        "snippet": "Catchup",
                        "internalDate": "1734179400000",
                        "payload": {
                            "headers": [
                                { "name": "From", "value": "Alex <alex@example.com>" },
                                { "name": "Subject", "value": format!("Subject {tid}") }
                            ]
                        }
                    }]
                })
                .to_string(),
            )
        } else {
            (404, vec![], json!({ "error": { "message": "not found" } }).to_string())
        }
    })
    .await;

    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-cp-token");

    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            initial_sync_batch_size: 2,
            batch_max_requests: 2,
            rate_limit_max_retries: 0,
            spam_sync_max_threads: 0,
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
        Arc::clone(&clock) as Arc<dyn QuotaClock>,
    );

    let mut checkpoints: Vec<String> = Vec::new();
    let mut on_batch = |_batch: Vec<hearth_core::FetchedThread>| Ok(());
    {
        let mut on_checkpoint = |cursor: &str, _deleted: &[String]| {
            checkpoints.push(cursor.to_string());
            Ok(())
        };
        let err = provider
            .sync_progressive_with_checkpoint(
                &sample_account(Some("100")),
                &mut on_batch,
                &mut on_checkpoint,
            )
            .await
            .unwrap_err();
        assert_eq!(err.provider_error_kind(), ProviderErrorKind::RateLimited);
    }
    assert_eq!(checkpoints, vec!["102"]);
    assert!(!saw_full.load(Ordering::SeqCst), "bulk catch-up must use format=metadata");

    // Advance past cooldown, stop failing slice 2, and resume from the saved checkpoint "102".
    clock.advance(Duration::from_secs(60));
    fail_slice_two.store(false, Ordering::SeqCst);
    {
        let mut on_checkpoint = |cursor: &str, _deleted: &[String]| {
            checkpoints.push(cursor.to_string());
            Ok(())
        };
        let details = provider
            .sync_progressive_with_checkpoint(
                &sample_account(Some("102")),
                &mut on_batch,
                &mut on_checkpoint,
            )
            .await
            .unwrap();
        assert_eq!(details.result.new_sync_cursor.as_deref(), Some("110"));
    }
    assert_eq!(checkpoints, vec!["102", "104", "106"]);

    // Threads 1 and 2 were NEVER re-fetched on resume.
    let all_fetched = fetched_ids.lock().unwrap().clone();
    assert_eq!(
        all_fetched,
        vec!["thr-c-1", "thr-c-2", "thr-c-3", "thr-c-4", "thr-c-5", "thr-c-6"]
    );
}

#[tokio::test]
async fn incremental_sync_refetches_thread_when_later_history_page_has_newer_history_id() {
    let fetched_count = Arc::new(AtomicUsize::new(0));
    let fetched_srv = Arc::clone(&fetched_count);

    let server = MockHttpServer::start_with_headers(move |req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/history?") {
            if req.target.contains("pageToken=p2") {
                // Page 2 has a newer mutation (historyId 150) on the same thread fetched on page 1.
                (
                    200,
                    vec![],
                    json!({
                        "history": [{
                            "id": "150",
                            "labelsAdded": [{
                                "message": { "id": "m-1", "threadId": "thr-x" }
                            }]
                        }],
                        "historyId": "150"
                    })
                    .to_string(),
                )
            } else {
                (
                    200,
                    vec![],
                    json!({
                        "history": [{
                            "id": "101",
                            "messagesAdded": [{
                                "message": { "id": "m-1", "threadId": "thr-x" }
                            }]
                        }],
                        "nextPageToken": "p2",
                        "historyId": "110"
                    })
                    .to_string(),
                )
            }
        } else if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads/thr-x") {
            let n = fetched_srv.fetch_add(1, Ordering::SeqCst);
            let hist = if n == 0 { "110" } else { "150" };
            (
                200,
                vec![],
                json!({
                    "id": "thr-x",
                    "historyId": hist,
                    "messages": [{
                        "id": "m-1",
                        "threadId": "thr-x",
                        "labelIds": ["INBOX"],
                        "snippet": "Cross page",
                        "internalDate": "1734179400000",
                        "payload": {
                            "headers": [
                                { "name": "From", "value": "Alex <alex@example.com>" },
                                { "name": "Subject", "value": "Cross page subject" }
                            ]
                        }
                    }]
                })
                .to_string(),
            )
        } else {
            (404, vec![], json!({ "error": { "message": "not found" } }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-xpage-token");
    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            spam_sync_max_threads: 0,
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
        Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0)) as Arc<dyn QuotaClock>,
    );

    let details = provider
        .sync_detailed(&sample_account(Some("100")))
        .await
        .unwrap();
    assert_eq!(details.result.new_sync_cursor.as_deref(), Some("150"));
    assert_eq!(
        fetched_count.load(Ordering::SeqCst),
        2,
        "thread mutated at historyId 150 > page 1 bound 110 must be re-fetched"
    );
}

#[tokio::test]
async fn rate_limit_exhaustion_returns_structured_rate_limited_and_blocks_tight_loop() {
    let request_count = Arc::new(AtomicUsize::new(0));
    let req_count_srv = Arc::clone(&request_count);

    let server = MockHttpServer::start_with_headers(move |_req| {
        req_count_srv.fetch_add(1, Ordering::SeqCst);
        (
            429,
            vec![("Retry-After".to_string(), "90".to_string())],
            json!({
                "error": {
                    "code": 429,
                    "message": "Quota exceeded for limit 'Units per minute per user'",
                    "errors": [{ "reason": "rateLimitExceeded" }]
                }
            })
            .to_string(),
        )
    })
    .await;

    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-rl-token");

    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
        Arc::clone(&clock) as Arc<dyn QuotaClock>,
    );

    let account = sample_account(None);
    // Retry-After: 90s exceeds inline sync wait (64s) -> fails immediately with RateLimited { 90 }.
    let err1 = provider.fetch_account_email(&account).await.unwrap_err();
    assert_eq!(err1.provider_error_kind(), ProviderErrorKind::RateLimited);
    assert_eq!(err1.retry_after_secs(), Some(90));
    assert!(!err1.is_auth_dead_token());
    assert!(provider.rate_limited_until(&account.id).is_some());
    assert_eq!(request_count.load(Ordering::SeqCst), 1);

    // An immediate second call (e.g. from another task or op) MUST NOT hit the server (no tight loop).
    let op = make_op(&account.id, "thr-99", OpKind::Archive, None);
    let err2 = provider.apply_op(&account, &op).await.unwrap_err();
    assert_eq!(err2.provider_error_kind(), ProviderErrorKind::RateLimited);
    assert_eq!(err2.retry_after_secs(), Some(90));
    assert_eq!(
        request_count.load(Ordering::SeqCst),
        1,
        "shared per-account cooldown must prevent a second HTTP request while rate-limited"
    );
}

#[tokio::test]
async fn initial_sync_10000_plus_messages_stays_under_gmail_quota_with_zero_403_and_hydrates_on_open()
{
    // 5,100 threads * 2 messages/thread = 10,200 synthetic messages.
    const TOTAL_THREADS: usize = 5_100;
    const MSGS_PER_THREAD: usize = 2;
    const GMAIL_UNITS_PER_MIN_CEILING: u32 = 15_000;

    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 0.5));
    let clock_srv = Arc::clone(&clock);
    let window_log: Arc<Mutex<VecDeque<(Duration, u32)>>> = Arc::new(Mutex::new(VecDeque::new()));
    let window_log_srv = Arc::clone(&window_log);
    let peak_units_per_min = Arc::new(AtomicUsize::new(0));
    let peak_srv = Arc::clone(&peak_units_per_min);
    let quota_errors = Arc::new(AtomicUsize::new(0));
    let quota_errors_srv = Arc::clone(&quota_errors);
    let metadata_fetches = Arc::new(AtomicUsize::new(0));
    let metadata_fetches_srv = Arc::clone(&metadata_fetches);
    let full_fetches = Arc::new(AtomicUsize::new(0));
    let full_fetches_srv = Arc::clone(&full_fetches);

    // Dedicated HTTP/1.1 keep-alive mock Gmail server that enforces Gmail's real
    // 15,000 quota units/minute/user rolling window against simulated VirtualQuotaClock time.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let clock_inner = Arc::clone(&clock_srv);
            let win_inner = Arc::clone(&window_log_srv);
            let peak_inner = Arc::clone(&peak_srv);
            let err_inner = Arc::clone(&quota_errors_srv);
            let meta_inner = Arc::clone(&metadata_fetches_srv);
            let full_inner = Arc::clone(&full_fetches_srv);

            tokio::spawn(async move {
                while let Some(req) = read_http_request(&mut stream).await {
                    let charge_quota = |units: u32| -> bool {
                        let now = clock_inner.elapsed();
                        let mut win = win_inner.lock().unwrap();
                        while let Some(&(ts, _)) = win.front() {
                            if now.saturating_sub(ts) >= Duration::from_secs(60) {
                                win.pop_front();
                            } else {
                                break;
                            }
                        }
                        let current_sum: u32 = win.iter().map(|&(_, u)| u).sum();
                        let next_sum = current_sum.saturating_add(units);
                        if next_sum > GMAIL_UNITS_PER_MIN_CEILING {
                            err_inner.fetch_add(1, Ordering::SeqCst);
                            return false;
                        }
                        win.push_back((now, units));
                        peak_inner.fetch_max(next_sum as usize, Ordering::SeqCst);
                        true
                    };

                    let (status, ct, body) = if req.method == "GET"
                        && req.target.starts_with("/gmail/v1/users/me/threads?")
                    {
                        if !charge_quota(10) {
                            (
                                403,
                                "application/json".to_string(),
                                json!({ "error": { "code": 403, "message": "Units per minute per user", "errors": [{ "reason": "userRateLimitExceeded" }] } }).to_string(),
                            )
                        } else {
                            let parsed =
                                Url::parse(&format!("http://127.0.0.1{}", req.target)).unwrap();
                            let params: HashMap<String, String> =
                                parsed.query_pairs().into_owned().collect();
                            let offset: usize = params
                                .get("pageToken")
                                .and_then(|s| s.parse().ok())
                                .unwrap_or(0);
                            let max_results: usize = params
                                .get("maxResults")
                                .and_then(|s| s.parse().ok())
                                .unwrap_or(100);
                            let end = (offset + max_results).min(TOTAL_THREADS);
                            let threads: Vec<Value> = (offset..end)
                                .map(|i| {
                                    json!({
                                        "id": format!("thr-{i}"),
                                        "historyId": format!("{}", 100_000 + i)
                                    })
                                })
                                .collect();
                            let mut obj = json!({ "threads": threads });
                            if end < TOTAL_THREADS {
                                obj["nextPageToken"] = json!(end.to_string());
                            }
                            (200, "application/json".to_string(), obj.to_string())
                        }
                    } else if req.method == "POST" && req.target == "/batch/gmail/v1" {
                        let sub_reqs = parse_batch_sub_requests(&req.body);
                        let cost = (sub_reqs.len() as u32) * 10;
                        if !charge_quota(cost) {
                            (
                                403,
                                "application/json".to_string(),
                                json!({ "error": { "code": 403, "message": "Units per minute per user", "errors": [{ "reason": "userRateLimitExceeded" }] } }).to_string(),
                            )
                        } else {
                            let mut parts = Vec::with_capacity(sub_reqs.len());
                            for (cid, path) in sub_reqs {
                                if path.contains("format=metadata") {
                                    meta_inner.fetch_add(1, Ordering::SeqCst);
                                }
                                let tid = path
                                    .strip_prefix("/gmail/v1/users/me/threads/")
                                    .and_then(|s| s.split('?').next())
                                    .unwrap();
                                // Build synthetic 2-message metadata payload (no MIME body).
                                let msgs = format!(
                                    "[{{\"id\":\"{tid}-m0\",\"threadId\":\"{tid}\",\"labelIds\":[\"INBOX\"],\"snippet\":\"Synthetic snippet\",\"internalDate\":\"1734179400000\",\"payload\":{{\"headers\":[{{\"name\":\"From\",\"value\":\"Sender <sender@example.com>\"}},{{\"name\":\"Subject\",\"value\":\"Sync {tid}\"}}]}}}},{{\"id\":\"{tid}-m1\",\"threadId\":\"{tid}\",\"labelIds\":[\"INBOX\"],\"snippet\":\"Reply snippet\",\"internalDate\":\"1734179460000\",\"payload\":{{\"headers\":[{{\"name\":\"From\",\"value\":\"Alex <alex@example.com>\"}},{{\"name\":\"Subject\",\"value\":\"Re: Sync {tid}\"}}]}}}}"
                                );
                                let thread_json = format!(
                                    "{{\"id\":\"{tid}\",\"historyId\":\"105100\",\"messages\":{msgs}]}}"
                                );
                                parts.push((cid, 200, None, thread_json));
                            }
                            let (ct, body) = format_batch_multipart_response(&parts);
                            (200, ct, body)
                        }
                    } else if req.method == "GET"
                        && req.target.starts_with("/gmail/v1/users/me/threads/thr-")
                    {
                        let _ = charge_quota(10);
                        if req.target.contains("format=full") {
                            full_inner.fetch_add(1, Ordering::SeqCst);
                        }
                        let tid = req
                            .target
                            .strip_prefix("/gmail/v1/users/me/threads/")
                            .and_then(|s| s.split('?').next())
                            .unwrap();
                        let full_json = json!({
                            "id": tid,
                            "historyId": "105100",
                            "messages": [{
                                "id": format!("{tid}-m0"),
                                "threadId": tid,
                                "labelIds": ["INBOX"],
                                "snippet": "Synthetic snippet",
                                "internalDate": "1734179400000",
                                "payload": {
                                    "mimeType": "text/plain",
                                    "headers": [
                                        { "name": "From", "value": "Sender <sender@example.com>" },
                                        { "name": "Subject", "value": format!("Sync {tid}") }
                                    ],
                                    "body": { "data": base64url_encode_no_pad(b"Full hydrated body on open") }
                                }
                            }]
                        })
                        .to_string();
                        (200, "application/json".to_string(), full_json)
                    } else {
                        (404, "application/json".to_string(), "{}".to_string())
                    };

                    let headers = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                        body.len()
                    );
                    if stream.write_all(headers.as_bytes()).await.is_err()
                        || stream.write_all(body.as_bytes()).await.is_err()
                    {
                        break;
                    }
                }
            });
        }
    });

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-10k-token");

    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: format!("http://{addr}"),
            initial_sync_max_threads: TOTAL_THREADS,
            initial_sync_batch_size: 20,
            batch_max_requests: 20,
            initial_sync_fetch_format: GmailFetchFormat::Metadata,
            spam_sync_max_threads: 0,
            quota: QuotaConfig::default(), // 6,000 units/min, 300 burst, 2 max in-flight
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::network::NoopNetworkLogSink),
        Arc::clone(&clock) as Arc<dyn QuotaClock>,
    );

    let account = sample_account(None);
    let mut batch_count = 0usize;
    let mut sample_metadata_thread: Option<hearth_core::FetchedThread> = None;
    let mut on_batch = |batch: Vec<hearth_core::FetchedThread>| -> hearth_core::Result<()> {
        batch_count += 1;
        if sample_metadata_thread.is_none() {
            sample_metadata_thread = batch.first().cloned();
        }
        Ok(())
    };

    let details = provider
        .sync_progressive(&account, &mut on_batch)
        .await
        .unwrap();

    assert_eq!(details.result.threads_upserted, TOTAL_THREADS);
    assert_eq!(
        details.result.messages_upserted,
        TOTAL_THREADS * MSGS_PER_THREAD
    );
    assert!(details.result.messages_upserted >= 10_000);
    assert!(batch_count >= 255);
    assert_eq!(
        quota_errors.load(Ordering::SeqCst),
        0,
        "10,200-message initial sync must complete with ZERO Gmail quota errors"
    );
    let peak = peak_units_per_min.load(Ordering::SeqCst);
    assert!(
        peak <= 6_400 && peak < GMAIL_UNITS_PER_MIN_CEILING as usize,
        "peak 60s quota usage ({peak}) must stay well below Gmail's 15,000/min limit"
    );
    assert_eq!(metadata_fetches.load(Ordering::SeqCst), TOTAL_THREADS);

    // Initial sync stored lean metadata (no MIME body downloaded during list sync).
    let meta_thread = sample_metadata_thread.expect("captured first metadata thread");
    assert_eq!(meta_thread.thread.subject, "Sync thr-0");
    assert_eq!(meta_thread.messages[0].body_text, None);
    assert_eq!(meta_thread.messages[0].body_html, None);

    // Opening the thread via `fetch_thread` loads the full MIME body cleanly via format=full.
    let opened = provider.fetch_thread(&account, "thr-0").await.unwrap();
    assert_eq!(full_fetches.load(Ordering::SeqCst), 1);
    assert_eq!(
        opened.messages[0].body_text.as_deref(),
        Some("Full hydrated body on open")
    );

    server_handle.abort();
}

#[tokio::test]
async fn dead_token_errors_all_map_to_auth_dead_token_and_login_hint_preserves_pkce() {
    let token_error_mode = Arc::new(Mutex::new("invalid_grant".to_string()));
    let mode_srv = Arc::clone(&token_error_mode);
    let api_401_always = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let api_401_srv = Arc::clone(&api_401_always);

    let server = MockHttpServer::start(move |req| {
        if req.method == "POST" && req.target == "/token" {
            let mode = mode_srv.lock().unwrap().clone();
            match mode.as_str() {
                "invalid_grant" => (
                    400,
                    json!({
                        "error": "invalid_grant",
                        "error_description": "Token has been expired or revoked."
                    })
                    .to_string(),
                ),
                "unauthorized_client" => (
                    401,
                    json!({
                        "error": "unauthorized_client",
                        "error_description": "Unauthorized client."
                    })
                    .to_string(),
                ),
                "invalid_client" => (
                    401,
                    json!({
                        "error": "invalid_client",
                        "error_description": "The OAuth client was not found."
                    })
                    .to_string(),
                ),
                "succeed" => (
                    200,
                    json!({
                        "access_token": "synthetic-fresh-but-rejected",
                        "expires_in": 3600,
                        "token_type": "Bearer"
                    })
                    .to_string(),
                ),
                _ => (400, json!({ "error": "invalid_grant" }).to_string()),
            }
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            if api_401_srv.load(Ordering::SeqCst) {
                (
                    401,
                    json!({ "error": { "code": 401, "message": "Invalid Credentials" } })
                        .to_string(),
                )
            } else {
                (
                    403,
                    json!({
                        "error": {
                            "code": 403,
                            "message": "Request had insufficient authentication scopes.",
                            "errors": [{ "reason": "insufficientPermissions" }]
                        }
                    })
                    .to_string(),
                )
            }
        } else {
            (404, json!({}).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "222222222222-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let account = sample_account(None);

    // 1. Missing Keychain tokens -> AuthDeadToken
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(err.is_auth_dead_token(), "missing tokens: {err:?}");
    assert_eq!(err.provider_error_kind(), ProviderErrorKind::AuthDeadToken);

    // 2. Expired access token with NO refresh token -> AuthDeadToken
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        &account.id,
        &OAuthTokens {
            access_token: "synthetic-expired".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(Utc::now() - ChronoDuration::minutes(10)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthDeadToken { .. }));

    // 3. `invalid_grant` (revoked/expired refresh token) -> AuthDeadToken
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        &account.id,
        &OAuthTokens {
            access_token: "synthetic-expired".to_string(),
            refresh_token: Some("synthetic-revoked-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(Utc::now() - ChronoDuration::minutes(10)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthDeadToken { ref reason, .. } if reason.contains("invalid_grant")));

    // 4. `unauthorized_client` -> AuthDeadToken
    *token_error_mode.lock().unwrap() = "unauthorized_client".to_string();
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthDeadToken { ref reason, .. } if reason.contains("unauthorized_client")));

    // 5. `invalid_client` -> AuthDeadToken
    *token_error_mode.lock().unwrap() = "invalid_client".to_string();
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthDeadToken { ref reason, .. } if reason.contains("invalid_client")));

    // 6. Persistent HTTP 401 even after refresh succeeds -> AuthDeadToken
    *token_error_mode.lock().unwrap() = "succeed".to_string();
    api_401_always.store(true, Ordering::SeqCst);
    store_valid_tokens(secrets.as_ref(), &account.id, "synthetic-valid-but-401");
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthDeadToken { .. }));

    // 7. Non-quota HTTP 403 insufficientPermissions -> AuthDeadToken
    api_401_always.store(false, Ordering::SeqCst);
    store_valid_tokens(secrets.as_ref(), &account.id, "synthetic-insufficient-scope");
    let err = provider.fetch_account_email(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthDeadToken { .. }));

    // 8. Reconnect OAuth helper passes `login_hint` while preserving PKCE S256 & minimal scope.
    let session = provider
        .start_oauth_flow_with_hint(Some("alex@example.com"))
        .await
        .unwrap();
    let auth_url = Url::parse(&session.authorize_url).unwrap();
    let query: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
    assert_eq!(query.get("login_hint").map(String::as_str), Some("alex@example.com"));
    assert_eq!(query.get("code_challenge_method").map(String::as_str), Some("S256"));
    assert_eq!(
        query.get("scope").map(String::as_str),
        Some(HEARTH_GMAIL_SCOPES.join(" ").as_str())
    );
}

#[tokio::test]
async fn timeout_and_network_errors_are_structured_and_never_classified_as_dead_token() {
    // 1. Slow server triggers reqwest timeout -> HearthError::Timeout.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let slow_addr = listener.local_addr().unwrap();
    let slow_handle = tokio::spawn(async move {
        if let Ok((_stream, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-timeout-token");
    let timeout_provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{slow_addr}"),
            request_timeout: Duration::from_millis(80),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let err = timeout_provider
        .fetch_account_email(&sample_account(None))
        .await
        .unwrap_err();
    assert_eq!(err.provider_error_kind(), ProviderErrorKind::Timeout);
    assert!(!err.is_auth_dead_token());
    assert!(!err.is_rate_limited());
    slow_handle.abort();

    // 2. Closed loopback port triggers connection refused -> HearthError::Network.
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    let net_provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{dead_addr}"),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let err = net_provider
        .fetch_account_email(&sample_account(None))
        .await
        .unwrap_err();
    assert_eq!(err.provider_error_kind(), ProviderErrorKind::Network);
    assert!(!err.is_auth_dead_token());
    assert!(!err.is_rate_limited());
}

#[tokio::test]
async fn writeback_ops_bulk_archive_idempotent_repair_helpers_and_invalid_id_rejection() {
    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            assert!(req.target.contains("labelIds=INBOX"));
            assert!(req.target.contains("maxResults=500"));
            if req.target.contains("pageToken=p2") {
                (
                    200,
                    json!({ "threads": [{ "id": "thr-in-3" }] }).to_string(),
                )
            } else {
                (
                    200,
                    json!({
                        "threads": [{ "id": "thr-in-1" }, { "id": "thr-in-2" }],
                        "nextPageToken": "p2"
                    })
                    .to_string(),
                )
            }
        } else if req.method == "POST" && req.target == "/gmail/v1/users/me/threads/thr-missing/modify" {
            (404, json!({ "error": { "message": "not found" } }).to_string())
        } else if req.method == "POST" && req.target.contains("/gmail/v1/users/me/threads/") {
            (200, json!({ "id": "ok" }).to_string())
        } else {
            (404, json!({}).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-wb-token");
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let account = sample_account(None);

    // 1. Paginated `list_inbox_thread_ids` (10 units / 500 IDs) for one-time archive repair (#121).
    let inbox_ids = provider.list_inbox_thread_ids(&account, 5).await.unwrap();
    assert_eq!(inbox_ids.len(), 3);
    assert!(inbox_ids.contains("thr-in-1"));
    assert!(inbox_ids.contains("thr-in-2"));
    assert!(inbox_ids.contains("thr-in-3"));

    // 2. Idempotent `archive_thread_background` handles both 200 and 404 as Ok(()).
    provider
        .archive_thread_background(&account, "acc-gmail-1:thr-in-1")
        .await
        .unwrap();
    provider
        .archive_thread_background(&account, "thr-missing")
        .await
        .unwrap();

    // 3. Bulk archive (10 concurrent ops) completes cleanly through shared per-account quota.
    let mut handles = Vec::new();
    for i in 0..10 {
        let p = provider.clone();
        let acc = account.clone();
        handles.push(tokio::spawn(async move {
            let op = make_op(&acc.id, &format!("acc-gmail-1:thr-bulk-{i}"), OpKind::Archive, None);
            p.apply_op(&acc, &op).await
        }));
    }
    for h in handles {
        h.await.unwrap().unwrap();
    }

    // 4. Rejects malformed/path-traversal thread IDs before making any HTTP call.
    let bad_op = make_op(&account.id, "../escape", OpKind::Archive, None);
    let bad_err = provider.apply_op(&account, &bad_op).await.unwrap_err();
    assert!(matches!(bad_err, HearthError::Config(_)));
}

#[tokio::test]
async fn official_signin_url_requests_expected_five_scopes_only() {
    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
            }),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // Official client requests EXACTLY 5 approved scopes in one flow when calendar OAuth is enabled.
    let hearth_session = provider.start_oauth_flow().await.unwrap();
    let hearth_url = Url::parse(&hearth_session.authorize_url).unwrap();
    let hearth_query: HashMap<String, String> = hearth_url.query_pairs().into_owned().collect();
    assert_eq!(
        hearth_query.get("include_granted_scopes"),
        None,
        "desktop OAuth must not send include_granted_scopes"
    );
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
            GOOGLE_CALENDAR_LIST_READONLY_SCOPE,
            GOOGLE_CALENDAR_EVENTS_SCOPE,
        ]
    );
    assert_eq!(hearth_scopes.len(), 4);
    assert!(!hearth_scopes.contains(&"https://www.googleapis.com/auth/contacts.other.readonly"));
    assert!(!hearth_scopes.contains(&"https://www.googleapis.com/auth/gmail.send"));
    assert!(!hearth_scopes.contains(&"https://mail.google.com/"));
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
                    "scope": GOOGLE_PEOPLE_CONTACTS_SCOPE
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
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let err = provider
        .exchange_code(
            "acc-no-mail",
            "synthetic-code",
            "synthetic-verifier",
            "http://127.0.0.1/cb",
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
async fn standalone_people_oauth_uses_official_client_without_include_granted_scopes() {
    const HEARTH_ID: &str = "111111111111-synthetichearth.apps.googleusercontent.com";

    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> = url::form_urlencoded::parse(req.body.as_bytes())
                .into_owned()
                .collect();
            assert_eq!(params.get("client_id").map(String::as_str), Some(HEARTH_ID));
            assert_eq!(
                params.get("client_secret").map(String::as_str),
                Some("SYNTHETIC-hearth-secret")
            );
            match params.get("code").map(String::as_str) {
                Some("hearth-with-gmail-code") => (
                    200,
                    json!({
                        "access_token": "synthetic-hearth-people-access",
                        "refresh_token": "synthetic-hearth-people-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}")
                    })
                    .to_string(),
                ),
                Some("hearth-people-only-code") => (
                    200,
                    json!({
                        "access_token": "synthetic-people-only-access",
                        "refresh_token": "synthetic-people-only-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_PEOPLE_CONTACTS_SCOPE
                    })
                    .to_string(),
                ),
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
                    "emailAddresses": [{ "value": "alex.only@example.com" }]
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
            panic!("Hearth Mail must never request /v1/otherContacts");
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
                client_id: HEARTH_ID.to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // 1. Standalone People consent URL omits `include_granted_scopes` and preserves main mail token.
    let hearth_session = provider
        .start_people_oauth(Some("alex.hearth@example.com"))
        .await
        .unwrap();
    let hearth_url = Url::parse(&hearth_session.authorize_url).unwrap();
    let hearth_q: HashMap<String, String> = hearth_url.query_pairs().into_owned().collect();
    assert_eq!(
        hearth_q.get("client_id").map(String::as_str),
        Some(HEARTH_ID)
    );
    assert_eq!(
        hearth_q.get("include_granted_scopes"),
        None,
        "desktop OAuth must not send include_granted_scopes"
    );
    assert_eq!(hearth_q.get("prompt").map(String::as_str), Some("consent"));
    assert_eq!(
        hearth_q.get("login_hint").map(String::as_str),
        Some("alex.hearth@example.com")
    );
    assert_eq!(
        hearth_q.get("scope").map(String::as_str),
        Some(GOOGLE_PEOPLE_CONTACTS_SCOPE)
    );
    assert!(!hearth_q
        .get("scope")
        .unwrap()
        .contains("contacts.other.readonly"));

    // Seed original main mail token to prove standalone People consent does not modify it.
    let main_mail_tokens = OAuthTokens {
        access_token: "synthetic-main-mail-access".to_string(),
        refresh_token: Some("synthetic-main-mail-refresh".to_string()),
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: None,
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-hearth-inc", &main_mail_tokens)
        .unwrap();

    let hearth_people_tokens = provider
        .exchange_people_code(
            "acc-hearth-inc",
            "alex.hearth@example.com",
            "hearth-with-gmail-code",
            "verifier-h",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
    assert_eq!(
        hearth_people_tokens.client_kind,
        LegacyOAuthClientKind::Hearth
    );
    let stored_hearth = hearth_mail_gmail::oauth::load_tokens_at_key(
        secrets.as_ref(),
        &people_token_secret_key("acc-hearth-inc"),
    )
    .unwrap();
    assert_eq!(stored_hearth.client_kind, LegacyOAuthClientKind::Hearth);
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
    assert_eq!(hearth_cards.len(), 1);
    assert_eq!(hearth_cards[0].emails, vec!["saved@example.com"]);

    // 2. Contacts-only token verifies identity via /v1/people/me?personFields=emailAddresses.
    let only_tokens = provider
        .exchange_people_code(
            "acc-people-only",
            "ALEX.ONLY@EXAMPLE.COM",
            "hearth-people-only-code",
            "verifier-o",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
    assert_eq!(only_tokens.client_kind, LegacyOAuthClientKind::Hearth);
    assert!(provider.has_people_authorization("acc-people-only"));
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
                GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()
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
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // Case 1: Verified via /gmail/v1/users/me/profile.
    let err1 = provider
        .exchange_people_code(
            "acc-target-1",
            "alice@example.com",
            "code-with-gmail",
            "verifier-1",
            "http://127.0.0.1/cb",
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
        .exchange_people_code(
            "acc-target-2",
            "alice@example.com",
            "code-people-only",
            "verifier-2",
            "http://127.0.0.1/cb",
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
                    "scope": format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}")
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
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // 1. No existing isolated People token -> fails cleanly and stores nothing.
    let err = provider
        .exchange_people_code(
            "acc-no-existing",
            "pat@example.com",
            "code-1",
            "verifier-1",
            "http://127.0.0.1/cb",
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
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens_at_key(
        secrets.as_ref(),
        &people_token_secret_key("acc-has-existing"),
        &existing_isolated,
    )
    .unwrap();

    let updated = provider
        .exchange_people_code(
            "acc-has-existing",
            "pat@example.com",
            "code-2",
            "verifier-2",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
    assert_eq!(updated.access_token, "synthetic-new-no-refresh-access");
    assert_eq!(
        updated.refresh_token.as_deref(),
        Some("synthetic-preserved-refresh")
    );
    assert_eq!(updated.client_kind, LegacyOAuthClientKind::Hearth);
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
            panic!("Hearth Mail must never request /v1/otherContacts");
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
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // 1. Legacy JSON without `client_kind` defaults to BringYourOwn and is refused as not authorized.
    let legacy_with_scope = json!({
        "access_token": "synthetic-legacy-ok",
        "refresh_token": "synthetic-legacy-refresh",
        "token_type": "Bearer",
        "scope": GOOGLE_PEOPLE_CONTACTS_SCOPE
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
    assert_eq!(loaded.client_kind, LegacyOAuthClientKind::BringYourOwn);
    assert!(token_has_any_people_scope(&loaded));
    assert!(!provider.has_people_authorization("acc-legacy-ok"));
    let mut legacy_account = sample_account(None);
    legacy_account.id = "acc-legacy-ok".to_string();
    legacy_account.email = "leg@example.com".to_string();
    let legacy_err = provider
        .fetch_google_people_contacts(&legacy_account)
        .await
        .unwrap_err();
    assert!(
        legacy_err.to_string().contains("not authorized")
            || matches!(legacy_err, HearthError::AuthDeadToken { .. }),
        "expected refusal for legacy BYO people token, got {legacy_err:?}"
    );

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

    // 3. Official client 403 omits "your Google Cloud project", 429 & 500 propagate.
    for (acc_id, access, expected_substr, forbidden_substr) in [
        (
            "acc-hearth-403",
            "token-403",
            "403",
            Some("your Google Cloud project"),
        ),
        ("acc-hearth-429", "token-429", "429", None),
        ("acc-hearth-500", "token-500", "500", None),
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
                client_kind: LegacyOAuthClientKind::Hearth,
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

/// #149 Phase A: Gmail Sent backfill queries `labelIds=SENT` & `q=newer_than:30d`, pages and
/// strictly caps at 500 newest threads, uses `QuotaPriority::Background`, works even when an
/// existing history cursor is already present, and propagates errors cleanly for retry.
#[tokio::test]
async fn sent_backfill_queries_sent_30d_caps_at_500_uses_background_quota_and_ignores_cursor() {
    assert_eq!(SENT_BACKFILL_MAX_THREADS, 500);
    assert_eq!(SENT_BACKFILL_DAYS, 30);

    // 550 synthetic sent threads across 2 pages (300 + 250) -> backfill must cap at newest 500.
    let server = MockHttpServer::start_with_headers(|req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            let parsed = Url::parse(&format!("http://localhost{}", req.target)).unwrap();
            let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
            assert_eq!(params.get("labelIds").map(String::as_str), Some("SENT"));
            assert_eq!(params.get("q").map(String::as_str), Some("newer_than:30d"));
            assert_eq!(
                params.get("includeSpamTrash").map(String::as_str),
                Some("false")
            );

            let (start, end, next_token) = match params.get("pageToken").map(String::as_str) {
                None => (0usize, 300usize, Some("page-2")),
                Some("page-2") => (300usize, 550usize, None),
                other => panic!("unexpected pageToken: {other:?}"),
            };
            let threads: Vec<Value> = (start..end)
                .map(|i| json!({ "id": format!("sent-thr-{i:04}"), "historyId": "9000" }))
                .collect();
            let mut body = json!({ "threads": threads });
            if let Some(tok) = next_token {
                body["nextPageToken"] = json!(tok);
            }
            (200, vec![], body.to_string())
        } else if req.method == "POST" && req.target == "/batch/gmail/v1" {
            // Return multipart/mixed response with one synthetic Sent thread per sub-request.
            let boundary = "sent_backfill_resp_boundary";
            let mut resp_body = String::new();
            let mut cur_cid: Option<String> = None;
            for line in req.body.lines() {
                if let Some(rest) = line.strip_prefix("Content-ID:") {
                    cur_cid = Some(
                        rest.trim()
                            .trim_start_matches('<')
                            .trim_end_matches('>')
                            .to_string(),
                    );
                } else if line.starts_with("GET /gmail/v1/users/me/threads/") {
                    let path = line.split_whitespace().nth(1).unwrap_or("");
                    let tid = path
                        .trim_start_matches("/gmail/v1/users/me/threads/")
                        .split('?')
                        .next()
                        .unwrap_or("unknown");
                    let cid = cur_cid.take().unwrap_or_else(|| "item-0".to_string());
                    let thread_json = json!({
                        "id": tid,
                        "historyId": "9000",
                        "snippet": format!("Sent body for {tid}"),
                        "messages": [{
                            "id": format!("msg-{tid}"),
                            "threadId": tid,
                            "labelIds": ["SENT"],
                            "snippet": format!("Sent body for {tid}"),
                            "internalDate": "1797300000000",
                            "payload": {
                                "mimeType": "text/plain",
                                "headers": [
                                    { "name": "From", "value": "Alex <alex@example.com>" },
                                    { "name": "To", "value": "Sam <sam@example.com>" },
                                    { "name": "Subject", "value": format!("Sent subject {tid}") },
                                    { "name": "Date", "value": "Tue, 15 Dec 2026 10:00:00 +0000" }
                                ]
                            }
                        }]
                    })
                    .to_string();
                    resp_body.push_str(&format!(
                        "--{boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-{cid}>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{thread_json}\r\n"
                    ));
                }
            }
            resp_body.push_str(&format!("--{boundary}--\r\n"));
            (
                200,
                vec![(
                    "Content-Type".to_string(),
                    format!("multipart/mixed; boundary={boundary}"),
                )],
                resp_body,
            )
        } else {
            (404, vec![], json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let tokens = OAuthTokens {
        access_token: "synthetic-sent-access".to_string(),
        refresh_token: Some("synthetic-sent-refresh".to_string()),
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail-1", &tokens).unwrap();

    // Use VirtualQuotaClock so 500 threads (5,000+ quota units) pace instantaneously in virtual
    // time AND prove QuotaPriority::Background respects the interactive_reserve_units floor!
    let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 0.5));
    let provider = GmailProvider::with_dependencies_and_clock(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            initial_sync_batch_size: 50,
            batch_max_requests: 50,
            quota: QuotaConfig {
                units_per_minute: 6_000,
                burst_units: 600,
                interactive_reserve_units: 100,
                max_in_flight_per_account: 2,
            },
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
        clock.clone(),
    );

    // Account ALREADY has a history cursor! Backfill must still run and ignore the cursor.
    let account = sample_account(Some("88888"));
    let mut batches_seen = 0usize;
    let mut collected = Vec::new();
    let mut on_batch = |batch: Vec<hearth_core::FetchedThread>| -> hearth_core::Result<()> {
        batches_seen += 1;
        collected.extend(batch);
        Ok(())
    };

    let summary = provider
        .backfill_sent_threads_progressive(&account, &mut on_batch)
        .await
        .unwrap();

    assert_eq!(summary.account_id, account.id);
    assert_eq!(summary.threads_fetched, 500);
    assert_eq!(summary.messages_fetched, 500);
    assert_eq!(collected.len(), 500);
    assert!(batches_seen >= 10, "expected progressive batches, got {batches_seen}");

    // Verify first and 500th thread IDs (0000..0499) and that 0500..0549 were NOT fetched.
    assert_eq!(collected[0].thread.provider_thread_id, "sent-thr-0000");
    assert_eq!(collected[499].thread.provider_thread_id, "sent-thr-0499");
    assert!(collected
        .iter()
        .all(|ft| ft.thread.label_ids.iter().any(|l| l == "SENT")));
    assert_eq!(
        collected[0].messages[0].to_addrs[0].email,
        "sam@example.com"
    );

    // Verify requests never touched history.list and sent exact Sent 30d params.
    let reqs = server.requests();
    let list_reqs: Vec<&RecordedHttpRequest> = reqs
        .iter()
        .filter(|r| r.method == "GET" && r.target.starts_with("/gmail/v1/users/me/threads?"))
        .collect();
    assert_eq!(list_reqs.len(), 2, "expected 2 paginated threads.list calls");
    assert!(reqs.iter().all(|r| !r.target.contains("/history")));

    // Verify QuotaPriority::Background pacing occurred and left interactive reserve usable
    // immediately without waiting (an Interactive call of 100 units succeeds with 0 extra sleep).
    let sleeps_before_interactive = clock.recorded_sleeps().len();
    assert!(
        sleeps_before_interactive > 0,
        "background quota pacing should have yielded virtual sleeps across 500 threads"
    );
    let _interactive_lease = provider
        .quota_manager()
        .acquire(
            &account.id,
            100,
            QuotaPriority::Interactive,
            Duration::from_secs(1),
        )
        .await
        .expect("interactive reserve must remain immediately available during/after background backfill");
    assert_eq!(
        clock.recorded_sleeps().len(),
        sleeps_before_interactive,
        "Interactive reserve must NOT have been starved by Background Sent backfill"
    );
}

/// #149 Phase A: Gmail Sent backfill returns Err cleanly on server error so callers do NOT mark
/// backfill complete and retry on next launch.
#[tokio::test]
async fn sent_backfill_returns_err_on_api_failure_for_retry() {
    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            (
                500,
                json!({ "error": { "code": 500, "message": "synthetic backend error" } })
                    .to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let tokens = OAuthTokens {
        access_token: "synthetic-sent-err-access".to_string(),
        refresh_token: None,
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail-1", &tokens).unwrap();

    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let account = sample_account(Some("12345"));
    let err = provider.backfill_sent_threads(&account).await.unwrap_err();
    assert!(
        err.to_string().contains("500") || err.to_string().contains("synthetic backend error"),
        "expected HTTP 500 error, got: {err}"
    );
}

#[tokio::test]
async fn gmail_send_selects_json_under_4mb_and_multipart_upload_over_4mb() {
    use hearth_core::OutgoingAttachment;

    let server = MockHttpServer::start(|req| {
        if req.method == "POST"
            && (req.target == "/gmail/v1/users/me/messages/send"
                || req.target == "/upload/gmail/v1/users/me/messages/send?uploadType=multipart")
        {
            (
                200,
                json!({ "id": "sent-msg-phase2", "threadId": "thr-phase2" }).to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let tokens = OAuthTokens {
        access_token: "synthetic-send-access".to_string(),
        refresh_token: None,
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail-1", &tokens).unwrap();

    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let account = sample_account(None);

    // 1. Small attachment + inline image (<= 4 MB raw) -> JSON /gmail/v1/users/me/messages/send
    let small_send = UserInitiatedSend::from_explicit_user_action(
        account.id.clone(),
        vec![EmailAddress {
            name: Some("Sam".to_string()),
            email: "sam@example.com".to_string(),
        }],
        vec![],
        vec![],
        "Small attachment + inline".to_string(),
        "See [image: logo] and report.".to_string(),
        Some("<p>See <img src=\"cid:img-logo@hearth.local\"> and report.</p>".to_string()),
        None,
        Some("acc-gmail-1:thr-phase2".to_string()),
        true,
    )
    .unwrap()
    .with_attachments(vec![
        OutgoingAttachment {
            id: "in-1".to_string(),
            filename: "logo.png".to_string(),
            mime_type: "image/png".to_string(),
            bytes: b"\x89PNG\r\n\x1a\n".to_vec(),
            is_inline: true,
            content_id: Some("img-logo@hearth.local".to_string()),
        },
        OutgoingAttachment {
            id: "att-1".to_string(),
            filename: "report.pdf".to_string(),
            mime_type: "application/pdf".to_string(),
            bytes: b"%PDF-1.4\nsmall".to_vec(),
            is_inline: false,
            content_id: None,
        },
    ]);

    let res_small = provider
        .send_message_with_idempotency(&account, &small_send, Some("idem-small-1"))
        .await
        .unwrap();
    assert_eq!(res_small.provider_message_id, "sent-msg-phase2");

    // 2. Large attachment (3.5 MB raw -> ~4.8 MB base64 RFC 2822 > 4 MB threshold)
    //    -> multipart upload /upload/gmail/v1/users/me/messages/send?uploadType=multipart
    let big_bytes = vec![0x5Au8; 3_500_000];
    let large_send = UserInitiatedSend::from_explicit_user_action(
        account.id.clone(),
        vec![EmailAddress {
            name: Some("Sam".to_string()),
            email: "sam@example.com".to_string(),
        }],
        vec![],
        vec![],
        "Large attachment".to_string(),
        "Attached archive.".to_string(),
        None,
        None,
        Some("acc-gmail-1:thr-phase2".to_string()),
        true,
    )
    .unwrap()
    .with_attachments(vec![OutgoingAttachment {
        id: "att-big".to_string(),
        filename: "archive.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        bytes: big_bytes,
        is_inline: false,
        content_id: None,
    }]);

    let res_large = provider
        .send_message_with_idempotency(&account, &large_send, Some("idem-large-1"))
        .await
        .unwrap();
    assert_eq!(res_large.provider_message_id, "sent-msg-phase2");

    let reqs = server.requests();
    assert_eq!(reqs.len(), 2);

    // First request: JSON endpoint with base64url raw + threadId
    assert_eq!(reqs[0].target, "/gmail/v1/users/me/messages/send");
    assert!(reqs[0]
        .headers
        .get("content-type")
        .is_some_and(|v| v.starts_with("application/json")));
    let json_body: Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(json_body["threadId"], "thr-phase2");
    let raw_decoded =
        String::from_utf8(base64_decode_lenient(json_body["raw"].as_str().unwrap()).unwrap())
            .unwrap();
    assert!(raw_decoded.contains("Content-Type: multipart/mixed;"));
    assert!(raw_decoded.contains("Content-Type: multipart/related;"));
    assert!(raw_decoded.contains("Content-ID: <img-logo@hearth.local>"));
    assert!(raw_decoded.contains("Content-Disposition: attachment; filename=\"report.pdf\""));

    // Second request: multipart upload endpoint with JSON metadata + message/rfc822 raw bytes
    assert_eq!(
        reqs[1].target,
        "/upload/gmail/v1/users/me/messages/send?uploadType=multipart"
    );
    assert!(reqs[1]
        .headers
        .get("content-type")
        .is_some_and(|v| v.starts_with("multipart/related; boundary=\"hearth-gmail-upload-")));
    assert!(reqs[1].body.contains("Content-Type: application/json; charset=UTF-8\r\n\r\n{\"threadId\":\"thr-phase2\"}"));
    assert!(reqs[1].body.contains("Content-Type: message/rfc822\r\n\r\n"));
    assert!(reqs[1].body.contains("Content-Disposition: attachment; filename=\"archive.bin\""));
}

#[tokio::test]
async fn phase4_gmail_drafts_create_update_multipart_get_list_delete_and_network_log() {
    use hearth_core::OutgoingAttachment;
    use hearth_mail_gmail::{GmailDraftWriteInput, InMemoryNetworkLogSink};

    let server = MockHttpServer::start(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/gmail/v1/users/me/drafts?maxResults=100") => (
            200,
            json!({
                "drafts": [
                    { "id": "r-draft-1", "message": { "id": "m-draft-1", "threadId": "thr-1" } },
                    { "id": "r-draft-2", "message": { "id": "m-draft-2" } }
                ],
                "nextPageToken": "page-2"
            })
            .to_string(),
        ),
        ("GET", "/gmail/v1/users/me/drafts?maxResults=100&pageToken=page-2") => (
            200,
            json!({
                "drafts": [
                    { "id": "r-draft-2", "message": { "id": "m-draft-2" } },
                    { "id": "r-draft-3", "message": { "id": "m-draft-3", "threadId": "thr-3" } }
                ]
            })
            .to_string(),
        ),
        ("GET", "/gmail/v1/users/me/drafts/r-draft-1?format=full") => {
            let html = r#"<p>Hello <img src="cid:img-inline@hearth.local"></p>"#;
            (
                200,
                json!({
                    "id": "r-draft-1",
                    "message": {
                        "id": "m-draft-1",
                        "threadId": "thr-1",
                        "internalDate": "1734200000000",
                        "payload": {
                            "mimeType": "multipart/mixed",
                            "headers": [
                                { "name": "To", "value": "Sam <sam@example.com>" },
                                { "name": "Cc", "value": "cc@example.com" },
                                { "name": "Bcc", "value": "bcc@example.com" },
                                { "name": "Subject", "value": "Draft sync check" },
                                { "name": "In-Reply-To", "value": "<msg-parent@example.com>" },
                                { "name": "References", "value": "<msg-root@example.com> <msg-parent@example.com>" }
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
                                                    "body": { "data": base64url_encode_no_pad(b"Hello plain") }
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
                                            "filename": "inline.png",
                                            "headers": [
                                                { "name": "Content-ID", "value": "<img-inline@hearth.local>" },
                                                { "name": "Content-Disposition", "value": "inline; filename=\"inline.png\"" }
                                            ],
                                            "body": { "data": base64url_encode_no_pad(b"INLINE-PNG-RAW"), "size": 14 }
                                        }
                                    ]
                                },
                                {
                                    "partId": "1",
                                    "mimeType": "application/pdf",
                                    "filename": "brief.pdf",
                                    "headers": [
                                        { "name": "Content-Disposition", "value": "attachment; filename=\"brief.pdf\"" }
                                    ],
                                    "body": { "attachmentId": "att-brief-1", "size": 15 }
                                }
                            ]
                        }
                    }
                })
                .to_string(),
            )
        }
        ("GET", "/gmail/v1/users/me/messages/m-draft-1/attachments/att-brief-1") => (
            200,
            json!({ "data": base64url_encode_no_pad(b"%PDF-1.4-draft!") }).to_string(),
        ),
        ("POST", "/gmail/v1/users/me/drafts") => (
            200,
            json!({
                "id": "r-created-1",
                "message": { "id": "m-created-1", "threadId": "thr-1" }
            })
            .to_string(),
        ),
        ("POST", "/upload/gmail/v1/users/me/drafts?uploadType=multipart") => (
            200,
            json!({
                "id": "r-created-big",
                "message": { "id": "m-created-big", "threadId": "thr-big" }
            })
            .to_string(),
        ),
        ("PUT", "/gmail/v1/users/me/drafts/r-created-1") => (
            200,
            json!({
                "id": "r-created-1",
                "message": { "id": "m-updated-1", "threadId": "thr-1" }
            })
            .to_string(),
        ),
        ("PUT", "/upload/gmail/v1/users/me/drafts/r-created-big?uploadType=multipart") => (
            200,
            json!({
                "id": "r-created-big",
                "message": { "id": "m-updated-big", "threadId": "thr-big" }
            })
            .to_string(),
        ),
        ("PUT", "/gmail/v1/users/me/drafts/r-gone") => (
            404,
            json!({ "error": { "code": 404, "message": "Requested entity was not found." } })
                .to_string(),
        ),
        ("DELETE", "/gmail/v1/users/me/drafts/r-created-1") => (204, String::new()),
        ("DELETE", "/gmail/v1/users/me/drafts/r-already-deleted") => (
            404,
            json!({ "error": { "code": 404, "message": "Not found" } }).to_string(),
        ),
        (m, t) => (404, json!({ "unexpected": format!("{m} {t}") }).to_string()),
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let tokens = OAuthTokens {
        access_token: "synthetic-drafts-access-token".to_string(),
        refresh_token: None,
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail-1", &tokens).unwrap();

    let net_log = Arc::new(InMemoryNetworkLogSink::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        Arc::clone(&net_log) as Arc<dyn hearth_mail_gmail::GmailNetworkLogSink>,
    );
    let account = sample_account(None);

    // 1. list_drafts paginates and deduplicates across pages.
    let listed = provider.list_drafts(&account).await.unwrap();
    assert_eq!(listed.len(), 3);
    assert_eq!(listed[0].draft_id, "r-draft-1");
    assert_eq!(listed[0].message_id, "m-draft-1");
    assert_eq!(listed[0].thread_id.as_deref(), Some("thr-1"));
    assert_eq!(listed[2].draft_id, "r-draft-3");

    // 2. get_draft parses headers, bodies, internalDate -> updated_at_ms, and parts;
    //    fetch_draft_part_bytes decodes inline data with 0 HTTP calls and fetches attachmentId.
    let detail = provider.get_draft(&account, "r-draft-1").await.unwrap();
    assert_eq!(detail.subject, "Draft sync check");
    assert_eq!(detail.to[0].email, "sam@example.com");
    assert_eq!(detail.cc[0].email, "cc@example.com");
    assert_eq!(detail.bcc[0].email, "bcc@example.com");
    assert_eq!(
        detail.in_reply_to.as_deref(),
        Some("<msg-parent@example.com>")
    );
    assert_eq!(
        detail.references,
        vec!["<msg-root@example.com>", "<msg-parent@example.com>"]
    );
    assert_eq!(detail.body_text, "Hello plain");
    assert_eq!(detail.updated_at_ms, 1_734_200_000_000);
    assert_eq!(detail.parts.len(), 2);

    let req_count_before_inline = server.requests().len();
    let inline_bytes = provider
        .fetch_draft_part_bytes(&account, &detail.message_id, &detail.parts[0])
        .await
        .unwrap();
    assert_eq!(inline_bytes, b"INLINE-PNG-RAW");
    assert_eq!(
        server.requests().len(),
        req_count_before_inline,
        "inline base64 part must require 0 extra HTTP requests"
    );

    let ext_bytes = provider
        .fetch_draft_part_bytes(&account, &detail.message_id, &detail.parts[1])
        .await
        .unwrap();
    assert_eq!(ext_bytes, b"%PDF-1.4-draft!");

    // 3. create_draft (<= 4 MiB JSON, allows empty recipients, preserves Bcc + threadId).
    let small_input = GmailDraftWriteInput {
        bcc: vec![EmailAddress {
            name: None,
            email: "secret-bcc@example.com".to_string(),
        }],
        subject: "Empty To draft".to_string(),
        body_text: "Work in progress".to_string(),
        thread_id: Some("acc-gmail-1:thr-1".to_string()),
        ..Default::default()
    };
    let created = provider.create_draft(&account, &small_input).await.unwrap();
    assert_eq!(created.draft_id, "r-created-1");
    assert_eq!(created.message_id, "m-created-1");
    assert!(created.encoded_size_bytes > 0);

    // 4. create_draft (> 4 MiB) uses /upload/gmail/v1/users/me/drafts?uploadType=multipart
    //    with {"message":{"threadId":"thr-big"}}.
    let big_input = GmailDraftWriteInput {
        subject: "Large draft".to_string(),
        body_text: "Has big file".to_string(),
        thread_id: Some("acc-gmail-1:thr-big".to_string()),
        attachments: vec![OutgoingAttachment {
            id: "att-big".to_string(),
            filename: "deck.bin".to_string(),
            mime_type: "application/octet-stream".to_string(),
            bytes: vec![0x42u8; 3_500_000],
            is_inline: false,
            content_id: None,
        }],
        ..Default::default()
    };
    let created_big = provider.create_draft(&account, &big_input).await.unwrap();
    assert_eq!(created_big.draft_id, "r-created-big");

    // 5. update_draft (<= 4 MiB JSON, > 4 MiB multipart, and 404 -> NotFound for AC 112).
    let updated = provider
        .update_draft(&account, "r-created-1", &small_input)
        .await
        .unwrap();
    assert_eq!(updated.message_id, "m-updated-1");

    let updated_big = provider
        .update_draft(&account, "r-created-big", &big_input)
        .await
        .unwrap();
    assert_eq!(updated_big.message_id, "m-updated-big");

    let missing_update = provider
        .update_draft(&account, "r-gone", &small_input)
        .await
        .expect_err("404 update must return NotFound");
    assert!(matches!(missing_update, HearthError::NotFound(_)));

    // 6. > 25 MiB draft fails locally with MessageTooLarge and ZERO HTTP requests!
    let req_count_before_huge = server.requests().len();
    let huge_input = GmailDraftWriteInput {
        subject: "Too big".to_string(),
        attachments: vec![OutgoingAttachment {
            id: "att-huge".to_string(),
            filename: "huge.bin".to_string(),
            mime_type: "application/octet-stream".to_string(),
            bytes: vec![0x01u8; 19 * 1024 * 1024],
            is_inline: false,
            content_id: None,
        }],
        ..Default::default()
    };
    let too_big_err = provider
        .create_draft(&account, &huge_input)
        .await
        .expect_err("draft > 25 MiB must fail");
    assert!(matches!(too_big_err, HearthError::MessageTooLarge { .. }));
    assert_eq!(
        server.requests().len(),
        req_count_before_huge,
        "oversized draft must emit 0 HTTP requests"
    );

    // 7. delete_draft treats both 204 and 404 as Ok(()).
    provider
        .delete_draft(&account, "r-created-1")
        .await
        .unwrap();
    provider
        .delete_draft(&account, "r-already-deleted")
        .await
        .unwrap();

    // 8. Verify exact wire payloads on recorded requests + network_log entries.
    let reqs = server.requests();
    let create_small_req = reqs
        .iter()
        .find(|r| r.method == "POST" && r.target == "/gmail/v1/users/me/drafts")
        .expect("POST drafts");
    let create_small_json: Value = serde_json::from_str(&create_small_req.body).unwrap();
    assert_eq!(create_small_json["message"]["threadId"], "thr-1");
    let decoded_rfc822 = String::from_utf8(
        base64_decode_lenient(create_small_json["message"]["raw"].as_str().unwrap()).unwrap(),
    )
    .unwrap();
    assert!(decoded_rfc822.contains("Bcc: secret-bcc@example.com\r\n"));
    assert!(!decoded_rfc822.contains("\r\nTo:"));

    let create_big_req = reqs
        .iter()
        .find(|r| {
            r.method == "POST"
                && r.target == "/upload/gmail/v1/users/me/drafts?uploadType=multipart"
        })
        .expect("POST multipart draft");
    assert!(create_big_req
        .body
        .contains("{\"message\":{\"threadId\":\"thr-big\"}}"));
    assert!(create_big_req
        .body
        .contains("Content-Type: message/rfc822\r\n\r\n"));

    let update_big_req = reqs
        .iter()
        .find(|r| {
            r.method == "PUT"
                && r.target == "/upload/gmail/v1/users/me/drafts/r-created-big?uploadType=multipart"
        })
        .expect("PUT multipart draft");
    assert!(update_big_req
        .body
        .contains("{\"id\":\"r-created-big\",\"message\":{\"threadId\":\"thr-big\"}}"));

    let entries = net_log.entries();
    assert_eq!(entries.len(), reqs.len());
    assert!(entries.iter().any(|e| {
        e.purpose == NetworkLogPurpose::MailMutation && e.path == "/gmail/v1/users/me/drafts"
    }));
    assert!(entries.iter().any(|e| {
        e.purpose == NetworkLogPurpose::MailSync && e.path == "/gmail/v1/users/me/drafts"
    }));
    for entry in &entries {
        assert!(entry.error.as_deref().is_none_or(|e| !e.contains("synthetic-drafts-access-token")));
    }

    // 9. Confirm exact 4-scope inventory (drafts use existing gmail.modify).
    assert!(HEARTH_GMAIL_SCOPES.contains(&GMAIL_MODIFY_SCOPE));
    assert!(!HEARTH_GMAIL_SCOPES.iter().any(|s| s.contains("compose") || s.contains("draft")));
    assert_eq!(APPROVED_GOOGLE_OAUTH_SCOPES.len(), 4);
}

#[tokio::test]
async fn calendar_oauth_release_gate_and_standalone_identity_verification() {
    const HEARTH_ID: &str = "111111111111-synthetichearth.apps.googleusercontent.com";

    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            match params.get("code").map(String::as_str) {
                Some("cal-code-ok") => (
                    200,
                    json!({
                        "access_token": "synthetic-cal-access",
                        "refresh_token": "synthetic-cal-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_CALENDAR_SCOPES.join(" ")
                    })
                    .to_string(),
                ),
                Some("cal-code-wrong") => (
                    200,
                    json!({
                        "access_token": "synthetic-cal-wrong-access",
                        "refresh_token": "synthetic-cal-wrong-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_CALENDAR_SCOPES.join(" ")
                    })
                    .to_string(),
                ),
                Some("cal-code-no-refresh") => (
                    200,
                    json!({
                        "access_token": "synthetic-cal-access-2",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_CALENDAR_SCOPES.join(" ")
                    })
                    .to_string(),
                ),
                _ => (400, json!({ "error": "invalid_grant" }).to_string()),
            }
        } else if req.method == "GET" && req.target == "/calendar/v3/users/me/calendarList/primary" {
            let auth = req
                .headers
                .get("authorization")
                .map(String::as_str)
                .unwrap_or("");
            if auth.contains("synthetic-cal-wrong-access") {
                (
                    200,
                    json!({ "id": "other@example.com", "primary": true }).to_string(),
                )
            } else {
                (
                    200,
                    json!({ "id": "Alice@example.com", "primary": true }).to_string(),
                )
            }
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let official_client = GmailOAuthClient {
        client_id: HEARTH_ID.to_string(),
        client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
    };

    // 1. Disabled by release gate -> start_calendar_oauth returns a clear Config error.
    let gated = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            calendar_api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(official_client.clone()),
            google_calendar_oauth_enabled: false,
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    assert!(!gated.is_google_calendar_oauth_enabled());
    assert!(!gated.oauth_client_status().google_calendar_oauth_enabled);
    let gated_signin = gated.start_oauth_flow().await.unwrap();
    let gated_url = Url::parse(&gated_signin.authorize_url).unwrap();
    let gated_scopes: Vec<String> = gated_url
        .query_pairs()
        .find(|(k, _)| k == "scope")
        .map(|(_, v)| v.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default();
    assert_eq!(gated_scopes.len(), 2, "{gated_scopes:?}");
    assert!(!gated_scopes.iter().any(|s| s.contains("calendar")));
    let gate_err = gated
        .start_calendar_oauth(Some("alice@example.com"))
        .await
        .err()
        .expect("calendar OAuth should be blocked when gated")
        .to_string();
    assert!(gate_err.contains("temporarily unavailable"), "{gate_err}");
    assert!(gate_err.contains("CalDAV"), "{gate_err}");

    // 2. Enabled -> standalone authorize URL requests exact 2 calendar scopes and omits include_granted_scopes.
    let enabled = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            calendar_api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(official_client),
            google_calendar_oauth_enabled: true,
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let session = enabled
        .start_calendar_oauth(Some("alice@example.com"))
        .await
        .unwrap();
    let auth_url = Url::parse(&session.authorize_url).unwrap();
    let q: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
    assert_eq!(q.get("include_granted_scopes"), None);
    let scopes: Vec<&str> = q.get("scope").unwrap().split_whitespace().collect();
    assert_eq!(
        scopes,
        vec![GOOGLE_CALENDAR_LIST_READONLY_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE]
    );

    // 3. Wrong Google account rejected via calendarList/primary and nothing persisted.
    let wrong_err = enabled
        .exchange_calendar_code(
            "acc-cal-wrong",
            "alice@example.com",
            "cal-code-wrong",
            "v-1",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap_err();
    assert!(
        wrong_err.to_string().contains(DIFFERENT_ACCOUNT_ERROR_MESSAGE),
        "{wrong_err}"
    );
    assert!(!secrets
        .has_secret(&calendar_token_secret_key("acc-cal-wrong"))
        .unwrap());

    // 4. Matching account stores isolated official token without touching main mail token.
    let main_tokens = OAuthTokens {
        access_token: "synthetic-main-access".to_string(),
        refresh_token: Some("synthetic-main-refresh".to_string()),
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: None,
        client_kind: LegacyOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-cal-ok", &main_tokens).unwrap();

    let cal_tokens = enabled
        .exchange_calendar_code(
            "acc-cal-ok",
            "alice@example.com",
            "cal-code-ok",
            "v-2",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
    assert_eq!(cal_tokens.client_kind, LegacyOAuthClientKind::Hearth);
    assert!(token_has_calendar_scopes(&cal_tokens));
    assert!(enabled.has_calendar_authorization("acc-cal-ok"));
    assert_eq!(
        hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-cal-ok").unwrap(),
        main_tokens
    );

    // 5. Reconnect omitting refresh_token preserves existing official refresh token.
    let updated = enabled
        .exchange_calendar_code(
            "acc-cal-ok",
            "alice@example.com",
            "cal-code-no-refresh",
            "v-3",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
    assert_eq!(updated.access_token, "synthetic-cal-access-2");
    assert_eq!(
        updated.refresh_token.as_deref(),
        Some("synthetic-cal-refresh")
    );
}

#[tokio::test]
async fn granular_google_permission_combinations_succeed_and_degrade_gracefully() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> = url::form_urlencoded::parse(req.body.as_bytes())
                .into_owned()
                .collect();
            let scope = match params.get("code").map(String::as_str) {
                Some("gmail-only") => GMAIL_MODIFY_SCOPE.to_string(),
                Some("gmail-contacts") => {
                    format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}")
                }
                Some("gmail-calendar") => format!(
                    "{GMAIL_MODIFY_SCOPE} {GOOGLE_CALENDAR_LIST_READONLY_SCOPE} {GOOGLE_CALENDAR_EVENTS_SCOPE}"
                ),
                Some("all-four") => HEARTH_GMAIL_SCOPES.join(" "),
                _ => return (400, json!({ "error": "invalid_grant" }).to_string()),
            };
            (
                200,
                json!({
                    "access_token": "synthetic-access",
                    "refresh_token": "synthetic-refresh",
                    "expires_in": 3600,
                    "token_type": "Bearer",
                    "scope": scope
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
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let cases = [
        ("acc-gmail-only", "gmail-only", false, false),
        ("acc-gmail-contacts", "gmail-contacts", true, false),
        ("acc-gmail-calendar", "gmail-calendar", false, true),
        ("acc-all-four", "all-four", true, true),
    ];

    for (acct_id, code, expect_contacts, expect_calendar) in cases {
        let tokens = provider
            .exchange_code(acct_id, code, "verifier", "http://127.0.0.1/cb")
            .await
            .unwrap();
        assert!(hearth_mail_gmail::oauth::token_has_gmail_modify_scope(
            &tokens
        ));
        assert_eq!(
            provider.has_people_authorization(acct_id),
            expect_contacts,
            "contacts auth mismatch for {code}"
        );
        assert_eq!(
            provider.has_calendar_authorization(acct_id),
            expect_calendar,
            "calendar auth mismatch for {code}"
        );
        assert!(
            !tokens
                .scope
                .as_deref()
                .unwrap_or("")
                .contains("contacts.other.readonly"),
            "contacts.other.readonly must never be present for {code}"
        );
    }
}
