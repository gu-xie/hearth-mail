use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use hearth_core::{
    AppConfig, Database, DraftProfile, DraftProfileKind, DraftProvider, DraftReplyMode,
    DraftRequest, DraftSuggestionKind, DraftTone, DraftingConfig, HealthStatus, HearthError,
    InMemorySecretStore, NetworkLogPurpose, PrivacyBadge, PrivacyConfig, SecretStore,
};
use hearth_draft::{
    sqlite_network_log_sink, AllowCloudFallbackApprover, CloudFallbackApprover,
    DenyCloudFallbackApprover, DraftRouter, OffDraftProvider, OpenAiCompatibleDraftProvider,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct CapturedHttpRequest {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: String,
}

#[derive(Debug, Clone)]
struct MockHttpResponse {
    status_line: String,
    body: String,
    delay: Duration,
    location: Option<String>,
    stall_body: bool,
}

impl MockHttpResponse {
    fn ok_json(body: serde_json::Value) -> Self {
        Self {
            status_line: "200 OK".to_string(),
            body: body.to_string(),
            delay: Duration::ZERO,
            location: None,
            stall_body: false,
        }
    }

    fn status(status_line: &str, body: &str) -> Self {
        Self {
            status_line: status_line.to_string(),
            body: body.to_string(),
            delay: Duration::ZERO,
            location: None,
            stall_body: false,
        }
    }

    fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

async fn spawn_mock_server(
    responses: Vec<MockHttpResponse>,
) -> (String, Arc<Mutex<Vec<CapturedHttpRequest>>>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock tcp listener");
    let addr = listener.local_addr().expect("local addr");
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let queue = Arc::new(Mutex::new(responses.into_iter().collect::<Vec<_>>()));

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let captured_inner = Arc::clone(&captured_clone);
            let queue_inner = Arc::clone(&queue);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;

                loop {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);

                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let end = pos + 4;
                            header_end = Some(end);
                            let header_str = String::from_utf8_lossy(&buf[..pos]);
                            for line in header_str.lines().skip(1) {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse::<usize>().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }

                    if let Some(end) = header_end {
                        if buf.len() >= end + content_length {
                            break;
                        }
                    }
                }

                if let Some(end) = header_end {
                    let header_text = String::from_utf8_lossy(&buf[..end - 4]);
                    let mut lines = header_text.lines();
                    let request_line = lines.next().unwrap_or_default();
                    let mut parts = request_line.split_whitespace();
                    let method = parts.next().unwrap_or_default().to_string();
                    let path = parts.next().unwrap_or_default().to_string();
                    let mut headers = BTreeMap::new();
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                        }
                    }
                    let body = String::from_utf8_lossy(&buf[end..end + content_length]).to_string();
                    captured_inner
                        .lock()
                        .expect("capture lock")
                        .push(CapturedHttpRequest {
                            method,
                            path,
                            headers,
                            body,
                        });
                }

                let next_resp = {
                    let mut guard = queue_inner.lock().expect("queue lock");
                    if guard.is_empty() {
                        MockHttpResponse::status("500 Internal Server Error", "{}")
                    } else {
                        guard.remove(0)
                    }
                };

                if !next_resp.delay.is_zero() {
                    tokio::time::sleep(next_resp.delay).await;
                }

                let location = next_resp
                    .location
                    .map(|url| format!("Location: {url}\r\n"))
                    .unwrap_or_default();
                let headers = format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{location}Connection: close\r\n\r\n",
                    next_resp.status_line,
                    next_resp.body.len(),
                );
                let _ = stream.write_all(headers.as_bytes()).await;
                if next_resp.stall_body {
                    // Hold the body until the client closes the connection.
                    let _ = stream.read(&mut [0]).await;
                } else {
                    let _ = stream.write_all(next_resp.body.as_bytes()).await;
                }
                let _ = stream.shutdown().await;
            });
        }
    });

    (format!("http://127.0.0.1:{}/v1", addr.port()), captured)
}

fn sample_draft_request(tone: Option<DraftTone>) -> DraftRequest {
    DraftRequest {
        request_id: "req-draft-1".to_string(),
        account_id: "acc-synthetic-1".to_string(),
        thread_id: Some("thr-synthetic-1".to_string()),
        prompt: "Confirm Tuesday at 10am works and ask for the agenda.".to_string(),
        thread_context: Some(
            "From: sender@example.com\nSubject: Project sync\nCan we meet Tuesday morning?"
                .to_string(),
        ),
        tone,
        ..DraftRequest::default()
    }
}

struct RecordingApprover {
    allow: bool,
    calls: AtomicUsize,
    saw_cloud_badge: AtomicBool,
}

impl RecordingApprover {
    fn new(allow: bool) -> Self {
        Self {
            allow,
            calls: AtomicUsize::new(0),
            saw_cloud_badge: AtomicBool::new(false),
        }
    }
}

#[async_trait]
impl CloudFallbackApprover for RecordingApprover {
    async fn approve_cloud_fallback(
        &self,
        from_profile: &str,
        to_profile: &str,
        badge: &PrivacyBadge,
    ) -> hearth_core::Result<bool> {
        assert_eq!(from_profile, "local");
        assert_eq!(to_profile, "cloud");
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.saw_cloud_badge.store(badge.is_cloud, Ordering::SeqCst);
        Ok(self.allow)
    }
}

#[tokio::test]
async fn off_draft_provider_disables_drafting_and_stays_on_device() {
    let provider = OffDraftProvider::new();
    assert_eq!(provider.id(), "off");
    assert!(!provider.leaves_device());

    let health = provider.health().await.expect("off health");
    assert_eq!(health.status, HealthStatus::Disabled);

    let err = provider
        .draft(sample_draft_request(Some(DraftTone::Concise)))
        .await
        .expect_err("off provider must reject draft");
    assert!(matches!(err, HearthError::Unsupported(_)));
}

#[tokio::test]
async fn generates_draft_with_tone_and_context_and_logs_to_sqlite() {
    let (base_url, captured) = spawn_mock_server(vec![MockHttpResponse::ok_json(
        serde_json::json!({
            "id": "chatcmpl-1",
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": "Hi there,\n\nTuesday at 10am works great for me. Could you share the agenda ahead of time?\n\nBest,\nAlex"
                }
            }]
        }),
    )])
    .await;

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db.clone());

    // Trailing slashes on base_url must normalize cleanly.
    let provider = OpenAiCompatibleDraftProvider::new(
        "local",
        format!("{base_url}///"),
        "qwen2.5:7b",
        None,
        Duration::from_secs(5),
        secrets,
        sink,
    )
    .expect("build provider");

    assert!(!provider.leaves_device());
    assert_eq!(provider.base_url(), base_url);

    let resp = provider
        .draft(sample_draft_request(Some(DraftTone::Warm)))
        .await
        .expect("draft response");

    assert_eq!(resp.request_id, "req-draft-1");
    assert_eq!(resp.provider_id, "local");
    assert_eq!(resp.model, "qwen2.5:7b");
    assert!(!resp.leaves_device);
    assert!(resp.body_text.contains("Tuesday at 10am works great"));

    let reqs = captured.lock().expect("captured lock");
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].method, "POST");
    assert_eq!(reqs[0].path, "/v1/chat/completions");
    assert!(!reqs[0].headers.contains_key("authorization"));

    let payload: serde_json::Value = serde_json::from_str(&reqs[0].body).expect("json body");
    assert_eq!(payload["model"], "qwen2.5:7b");
    assert_eq!(payload["stream"], false);
    let system_msg = payload["messages"][0]["content"].as_str().unwrap();
    let user_msg = payload["messages"][1]["content"].as_str().unwrap();
    assert!(system_msg.contains("Tone: warm"));
    assert!(system_msg.contains("human review only"));
    assert!(user_msg.contains("Project sync"));
    assert!(user_msg.contains("Confirm Tuesday at 10am"));

    let logs = db.list_network_log(10).expect("list network log");
    assert_eq!(logs.len(), 1);
    let entry = &logs[0];
    assert_eq!(entry.purpose, NetworkLogPurpose::Draft);
    assert_eq!(entry.provider_id, "local");
    assert_eq!(entry.method, "POST");
    assert_eq!(entry.host, "127.0.0.1");
    assert_eq!(entry.path, "/v1/chat/completions");
    assert_eq!(entry.status_code, Some(200));
    assert!(entry.bytes_sent > 0);
    assert!(entry.bytes_received > 0);
    assert!(entry.user_approved);
    assert!(entry.error.is_none());
}

#[tokio::test]
async fn attaches_bearer_key_exclusively_from_secret_store() {
    let (base_url, captured) = spawn_mock_server(vec![MockHttpResponse::ok_json(
        serde_json::json!({
            "choices": [{"message": {"content": "Draft ready."}}]
        }),
    )])
    .await;

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db.clone());

    let provider = OpenAiCompatibleDraftProvider::new(
        "authed-local",
        &base_url,
        "qwen2.5-14b-instruct",
        Some("hearth.draft.test".to_string()),
        Duration::from_secs(5),
        secrets.clone(),
        sink,
    )
    .expect("build provider");

    // Missing secret must fail cleanly before any HTTP call.
    let err = provider
        .draft(sample_draft_request(Some(DraftTone::Direct)))
        .await
        .expect_err("missing keychain secret must fail");
    assert!(matches!(err, HearthError::SecretStore(_)));
    assert!(captured.lock().unwrap().is_empty());

    // Store synthetic token in SecretStore and retry.
    secrets
        .set_secret("hearth.draft.test", "synthetic-bearer-token")
        .expect("set secret");

    let resp = provider
        .draft(sample_draft_request(Some(DraftTone::Formal)))
        .await
        .expect("draft with secret");
    assert_eq!(resp.body_text, "Draft ready.");

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 1);
    assert_eq!(
        reqs[0].headers.get("authorization").map(String::as_str),
        Some("Bearer synthetic-bearer-token")
    );
}

#[tokio::test]
async fn health_checks_models_endpoint_and_records_network_log() {
    let (base_url, captured) = spawn_mock_server(vec![
        MockHttpResponse::ok_json(serde_json::json!({"data": [{"id": "qwen2.5:7b"}]})),
        MockHttpResponse::status("401 Unauthorized", r#"{"error":"unauthorized"}"#),
        MockHttpResponse::status("503 Service Unavailable", r#"{"error":"busy"}"#),
    ])
    .await;

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db.clone());

    let provider = OpenAiCompatibleDraftProvider::new(
        "local",
        &base_url,
        "qwen2.5:7b",
        None,
        Duration::from_secs(5),
        secrets,
        sink,
    )
    .expect("build provider");

    let h1 = provider.health().await.expect("health 1");
    assert_eq!(h1.status, HealthStatus::Healthy);
    assert!(h1.latency_ms.is_some());

    let h2 = provider.health().await.expect("health 2");
    assert_eq!(h2.status, HealthStatus::Degraded);

    let h3 = provider.health().await.expect("health 3");
    assert_eq!(h3.status, HealthStatus::Unavailable);

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert!(reqs.iter().all(|r| r.method == "GET" && r.path == "/v1/models"));

    let logs = db.list_network_log(10).expect("logs");
    assert_eq!(logs.len(), 3);
    assert!(logs.iter().all(|l| l.purpose == NetworkLogPurpose::Draft && l.method == "GET"));
}

#[tokio::test]
async fn router_falls_back_on_http_error_and_timeout_and_logs_both_calls() {
    // Primary returns 500 first, then times out on second request.
    let (primary_url, _) = spawn_mock_server(vec![
        MockHttpResponse::status("500 Internal Server Error", r#"{"error":"boom"}"#),
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{"message": {"content": "Too late"}}]
        }))
        .with_delay(Duration::from_millis(250)),
    ])
    .await;

    let (backup_url, _) = spawn_mock_server(vec![
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{"message": {"content": "Fallback reply 1"}}]
        })),
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{"message": {"content": "Fallback reply 2"}}]
        })),
    ])
    .await;

    let cfg = AppConfig {
        drafting: DraftingConfig {
            active: "primary".to_string(),
            fallback: vec!["backup".to_string()],
            timeout_ms: 80,
            ask_before_cloud_fallback: true,
            auto_draft_on_reply: true,
            profiles: BTreeMap::from([
                (
                    "primary".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(primary_url),
                        model: Some("model-a".to_string()),
                        keychain_item: None,
                    },
                ),
                (
                    "backup".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(backup_url),
                        model: Some("model-b".to_string()),
                        keychain_item: None,
                    },
                ),
            ]),
        },
        ..AppConfig::default()
    };

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db.clone());
    let router = DraftRouter::from_config(&cfg, secrets, sink).expect("build router");

    // 1) Fallback on HTTP 500
    let r1 = router
        .draft(sample_draft_request(Some(DraftTone::Concise)))
        .await
        .expect("fallback on 500");
    assert_eq!(r1.provider_id, "backup");
    assert_eq!(r1.body_text, "Fallback reply 1");

    // 2) Fallback on timeout
    let r2 = router
        .draft(sample_draft_request(Some(DraftTone::Direct)))
        .await
        .expect("fallback on timeout");
    assert_eq!(r2.provider_id, "backup");
    assert_eq!(r2.body_text, "Fallback reply 2");

    let logs = db.list_network_log(20).expect("network logs");
    assert_eq!(logs.len(), 4);
    assert_eq!(
        logs.iter().filter(|l| l.provider_id == "primary" && l.error.is_some()).count(),
        2
    );
    assert_eq!(
        logs.iter().filter(|l| l.provider_id == "backup" && l.status_code == Some(200)).count(),
        2
    );
}

#[tokio::test]
async fn router_blocks_cloud_profiles_in_local_only_mode() {
    let (local_url, _) = spawn_mock_server(vec![MockHttpResponse::status(
        "500 Internal Server Error",
        "{}",
    )])
    .await;

    let mut cfg = AppConfig {
        privacy: PrivacyConfig {
            local_only_mode: true,
            ask_before_cloud_fallback: false,
            ..PrivacyConfig::default()
        },
        drafting: DraftingConfig {
            active: "cloud".to_string(),
            fallback: vec![],
            timeout_ms: 500,
            ask_before_cloud_fallback: false,
            auto_draft_on_reply: true,
            profiles: BTreeMap::from([(
                "cloud".to_string(),
                DraftProfile {
                    kind: DraftProfileKind::OpenaiCompatible,
                    base_url: Some("https://api.example.invalid/v1".to_string()),
                    model: Some("cloud-model".to_string()),
                    keychain_item: None,
                },
            )]),
        },
        ..AppConfig::default()
    };

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db.clone());

    let router = DraftRouter::from_config(&cfg, secrets.clone(), sink.clone()).expect("router");
    let err = router
        .draft(sample_draft_request(None))
        .await
        .expect_err("cloud active must be blocked in local_only_mode");
    assert!(matches!(err, HearthError::ApprovalRequired(_)));
    assert!(db.list_network_log(10).unwrap().is_empty());

    // Also block cloud fallback after local failure when local_only_mode = true.
    cfg.drafting = DraftingConfig {
        active: "local".to_string(),
        fallback: vec!["cloud".to_string()],
        timeout_ms: 500,
        ask_before_cloud_fallback: false,
        auto_draft_on_reply: true,
        profiles: BTreeMap::from([
            (
                "local".to_string(),
                DraftProfile {
                    kind: DraftProfileKind::OpenaiCompatible,
                    base_url: Some(local_url),
                    model: Some("local-model".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "cloud".to_string(),
                DraftProfile {
                    kind: DraftProfileKind::OpenaiCompatible,
                    base_url: Some("https://api.example.invalid/v1".to_string()),
                    model: Some("cloud-model".to_string()),
                    keychain_item: None,
                },
            ),
        ]),
    };

    let router2 = DraftRouter::from_config(&cfg, secrets, sink).expect("router2");
    let err2 = router2
        .draft(sample_draft_request(None))
        .await
        .expect_err("cloud fallback must be blocked in local_only_mode");
    assert!(matches!(err2, HearthError::ApprovalRequired(_)));
    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].provider_id, "local");
}

#[tokio::test]
async fn router_enforces_ask_before_cloud_fallback_guard() {
    let (local_url, _) = spawn_mock_server(vec![
        MockHttpResponse::status("500 Internal Server Error", "{}"),
        MockHttpResponse::status("500 Internal Server Error", "{}"),
    ])
    .await;

    let cfg = AppConfig {
        privacy: PrivacyConfig {
            local_only_mode: false,
            ask_before_cloud_fallback: true,
            ..PrivacyConfig::default()
        },
        drafting: DraftingConfig {
            active: "local".to_string(),
            fallback: vec!["cloud".to_string()],
            timeout_ms: 200,
            ask_before_cloud_fallback: true,
            auto_draft_on_reply: true,
            profiles: BTreeMap::from([
                (
                    "local".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(local_url),
                        model: Some("local-model".to_string()),
                        keychain_item: None,
                    },
                ),
                (
                    "cloud".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some("https://api.example.invalid/v1".to_string()),
                        model: Some("cloud-model".to_string()),
                        keychain_item: Some("hearth.cloud".to_string()),
                    },
                ),
            ]),
        },
        ..AppConfig::default()
    };

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret("hearth.cloud", "synthetic-cloud-key")
        .expect("store synthetic cloud key");
    let sink = sqlite_network_log_sink(db.clone());

    // 1) Denied by approver -> 0 network calls to cloud host.
    let deny_approver = Arc::new(RecordingApprover::new(false));
    let router_deny = DraftRouter::from_config_with_approver(
        &cfg,
        secrets.clone(),
        sink.clone(),
        deny_approver.clone(),
    )
    .expect("router deny");

    let err = router_deny
        .draft(sample_draft_request(None))
        .await
        .expect_err("denied cloud fallback must fail");
    assert!(matches!(err, HearthError::ApprovalRequired(_)));
    assert_eq!(deny_approver.calls.load(Ordering::SeqCst), 1);
    assert!(deny_approver.saw_cloud_badge.load(Ordering::SeqCst));

    let logs_after_deny = db.list_network_log(10).unwrap();
    assert_eq!(logs_after_deny.len(), 1);
    assert_eq!(logs_after_deny[0].provider_id, "local");

    // 2) Default approver also denies.
    let router_default = DraftRouter::from_config(&cfg, secrets.clone(), sink.clone())
        .expect("router default");
    assert!(matches!(
        router_default.draft(sample_draft_request(None)).await,
        Err(HearthError::ApprovalRequired(_))
    ));

    // 3) Approved -> attempts cloud fallback (logs attempt to api.example.invalid).
    let allow_approver = Arc::new(RecordingApprover::new(true));
    let router_allow = DraftRouter::from_config_with_approver(
        &cfg,
        secrets,
        sink,
        allow_approver.clone(),
    )
    .expect("router allow");
    let _ = router_allow.draft(sample_draft_request(None)).await;
    assert_eq!(allow_approver.calls.load(Ordering::SeqCst), 1);
    let logs_after_allow = db.list_network_log(20).unwrap();
    assert!(logs_after_allow
        .iter()
        .any(|l| l.provider_id == "cloud" && l.host == "api.example.invalid" && l.user_approved));
}

#[test]
fn leaves_device_strictly_computed_from_endpoint_url() {
    let db = Database::open_in_memory().expect("db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db);

    let loopback = OpenAiCompatibleDraftProvider::new(
        "mac",
        "http://127.0.0.1:11434/v1",
        "qwen2.5:7b",
        None,
        Duration::from_secs(1),
        secrets.clone(),
        sink.clone(),
    )
    .unwrap();
    assert!(!loopback.leaves_device());
    assert_eq!(loopback.privacy_badge().label, "Stays on this Mac");

    let lan = OpenAiCompatibleDraftProvider::new(
        "studio",
        "http://studio.local:8081/v1",
        "qwen2.5-14b-instruct",
        None,
        Duration::from_secs(1),
        secrets.clone(),
        sink.clone(),
    )
    .unwrap();
    assert!(lan.leaves_device());
    assert!(!lan.privacy_badge().is_cloud);
    assert_eq!(lan.privacy_badge().label, "Stays on your network");

    let cloud = OpenAiCompatibleDraftProvider::new(
        "cloud",
        "https://api.openai.com/v1",
        "gpt-4o-mini",
        None,
        Duration::from_secs(1),
        secrets,
        sink,
    )
    .unwrap();
    assert!(cloud.leaves_device());
    assert!(cloud.privacy_badge().is_cloud);
    assert_eq!(cloud.privacy_badge().label, "Sends email text");

    // Ensure unused helper constructors compile cleanly.
    let _ = DenyCloudFallbackApprover;
    let _ = AllowCloudFallbackApprover;
}

#[tokio::test]
async fn drafting_logs_redirect_without_contacting_target() {
    let (target_url, target_requests) = spawn_mock_server(vec![]).await;
    let redirect = MockHttpResponse {
        location: Some(target_url),
        stall_body: true,
        ..MockHttpResponse::status("307 Temporary Redirect", "body never delivered")
    };
    let (base_url, _) = spawn_mock_server(vec![redirect.clone(), redirect]).await;

    let db = Database::open_in_memory().unwrap();
    let provider = OpenAiCompatibleDraftProvider::new(
        "local",
        base_url,
        "test-model",
        None,
        Duration::from_secs(5),
        Arc::new(InMemorySecretStore::new()),
        sqlite_network_log_sink(db.clone()),
    )
    .unwrap();

    let (error, health) = tokio::time::timeout(Duration::from_secs(2), async {
        let error = provider.draft(sample_draft_request(None)).await.unwrap_err();
        let health = provider.health().await.unwrap();
        (error, health)
    })
    .await
    .expect("draft and health should return without waiting for the redirect body");
    let message = "HTTP 307 redirect was not followed";
    assert!(error.to_string().contains(message));
    assert_eq!(health.status, HealthStatus::Unavailable);
    assert_eq!(health.message.as_deref(), Some(message));
    assert!(target_requests.lock().unwrap().is_empty());

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    assert!(logs.iter().any(|entry| entry.method == "POST"));
    assert!(logs.iter().any(|entry| entry.method == "GET"));
    for entry in logs {
        assert_eq!(entry.host, "127.0.0.1");
        assert_eq!(entry.status_code, Some(307));
        assert_eq!(entry.bytes_received, 0);
        assert_eq!(entry.error.as_deref(), Some(message));
    }
}

#[test]
fn build_chat_messages_encodes_reply_reply_all_and_forward_with_recipients() {
    // 1) Reply mode with single To recipient and sender identity.
    let reply_req = DraftRequest {
        request_id: "req-reply".to_string(),
        account_id: "acc-1".to_string(),
        thread_id: Some("thr-1".to_string()),
        prompt: String::new(),
        thread_context: Some("From: alice@example.com\nCan you send the Q3 deck?".to_string()),
        tone: Some(DraftTone::Concise),
        reply_mode: DraftReplyMode::Reply,
        to: vec!["Alice Chen <alice@example.com>".to_string()],
        cc: vec![],
        subject: Some("Re: Q3 deck".to_string()),
        self_address: Some("Alex Example <alex@example.com>".to_string()),
        category: None,
        ..DraftRequest::default()
    };
    let reply_msgs = OpenAiCompatibleDraftProvider::build_chat_messages(&reply_req);
    assert_eq!(reply_msgs.len(), 2);
    assert!(reply_msgs[0].content.contains("Action: Reply."));
    assert!(reply_msgs[0].content.contains("Alex Example <alex@example.com>"));
    assert!(reply_msgs[0].content.contains("Do not include a Subject: line"));
    assert!(reply_msgs[0].content.contains("markdown code fences"));
    assert!(reply_msgs[1].content.contains("Action: Reply"));
    assert!(reply_msgs[1].content.contains("From: Alex Example <alex@example.com>"));
    assert!(reply_msgs[1].content.contains("To: Alice Chen <alice@example.com>"));
    assert!(reply_msgs[1].content.contains("Subject: Re: Q3 deck"));
    assert!(reply_msgs[1].content.contains("Thread context:"));
    assert!(reply_msgs[1].content.contains("Draft a concise, context-aware reply"));

    // 2) Reply All mode with multiple To and Cc recipients.
    let reply_all_req = DraftRequest {
        request_id: "req-reply-all".to_string(),
        account_id: "acc-1".to_string(),
        thread_id: Some("thr-2".to_string()),
        prompt: String::new(),
        thread_context: Some("From: alice@example.com\nLet's align on launch date.".to_string()),
        tone: Some(DraftTone::Direct),
        reply_mode: DraftReplyMode::ReplyAll,
        to: vec![
            "Alice Chen <alice@example.com>".to_string(),
            "Bob Park <bob@example.com>".to_string(),
        ],
        cc: vec!["Ops Team <ops@example.com>".to_string()],
        subject: Some("Re: Launch date".to_string()),
        self_address: Some("alex@example.com".to_string()),
        category: None,
        ..DraftRequest::default()
    };
    let ra_msgs = OpenAiCompatibleDraftProvider::build_chat_messages(&reply_all_req);
    assert!(ra_msgs[0].content.contains("Action: Reply All."));
    assert!(ra_msgs[0].content.contains("everyone listed in To and Cc"));
    assert!(ra_msgs[1].content.contains("Action: Reply All"));
    assert!(ra_msgs[1]
        .content
        .contains("To: Alice Chen <alice@example.com>, Bob Park <bob@example.com>"));
    assert!(ra_msgs[1].content.contains("Cc: Ops Team <ops@example.com>"));
    assert!(ra_msgs[1].content.contains("group reply addressing everyone in To and Cc"));

    // 3) Forward mode with new recipients AND empty-recipient handling.
    let forward_req = DraftRequest {
        request_id: "req-fwd".to_string(),
        account_id: "acc-1".to_string(),
        thread_id: Some("thr-3".to_string()),
        prompt: String::new(),
        thread_context: Some("From: vendor@example.com\nInvoice #42 attached.".to_string()),
        tone: Some(DraftTone::Concise),
        reply_mode: DraftReplyMode::Forward,
        to: vec!["Finance <finance@company.test>".to_string()],
        cc: vec!["Manager <mgr@company.test>".to_string()],
        subject: Some("Fwd: Invoice #42".to_string()),
        self_address: Some("alex@example.com".to_string()),
        category: None,
        ..DraftRequest::default()
    };
    let fwd_msgs = OpenAiCompatibleDraftProvider::build_chat_messages(&forward_req);
    assert!(fwd_msgs[0].content.contains("Action: Forward."));
    assert!(fwd_msgs[0]
        .content
        .contains("Do NOT repeat or copy the forwarded email verbatim"));
    assert!(fwd_msgs[1].content.contains("Action: Forward"));
    assert!(fwd_msgs[1].content.contains("To: Finance <finance@company.test>"));
    assert!(fwd_msgs[1].content.contains("Cc: Manager <mgr@company.test>"));
    assert!(fwd_msgs[1].content.contains("Forwarded email context:"));
    assert!(fwd_msgs[1].content.contains("forwarding introduction note"));

    let forward_no_to = DraftRequest {
        to: vec![],
        cc: vec![],
        ..forward_req
    };
    let fwd_no_to_msgs = OpenAiCompatibleDraftProvider::build_chat_messages(&forward_no_to);
    assert!(fwd_no_to_msgs[1].content.contains("To: (not yet specified)"));
}

#[tokio::test]
async fn draft_cleans_accidental_markdown_fences_and_subject_header() {
    let (base_url, _) = spawn_mock_server(vec![
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "message": {
                    "content": "```text\nSubject: Re: Project sync\n\nHi Alice,\n\nTuesday at 10am works for me.\n```"
                }
            }]
        })),
    ])
    .await;

    let db = Database::open_in_memory().expect("db");
    let provider = OpenAiCompatibleDraftProvider::new(
        "local",
        &base_url,
        "qwen2.5:7b",
        None,
        Duration::from_secs(5),
        Arc::new(InMemorySecretStore::new()),
        sqlite_network_log_sink(db),
    )
    .expect("provider");

    let resp = provider
        .draft(sample_draft_request(Some(DraftTone::Concise)))
        .await
        .expect("draft succeeds");
    assert_eq!(resp.body_text, "Hi Alice,\n\nTuesday at 10am works for me.");
}

#[tokio::test]
async fn draft_applies_category_guidance_trims_long_context_and_sets_fast_max_tokens() {
    let (base_url, captured) = spawn_mock_server(vec![
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{ "message": { "content": "Approved — let's ship today." } }]
        })),
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{ "message": { "content": "Worth a quick read — sharing the digest below." } }]
        })),
    ])
    .await;

    let db = Database::open_in_memory().expect("db");
    let provider = OpenAiCompatibleDraftProvider::new(
        "local",
        &base_url,
        "qwen2.5:7b",
        None,
        Duration::from_secs(5),
        Arc::new(InMemorySecretStore::new()),
        sqlite_network_log_sink(db),
    )
    .expect("provider");

    // 1) Empty prompt (auto-ghost) with Important category + huge quoted chain
    let long_quoted_tail = format!(
        "Can you approve the Q4 release checklist before 3pm?\n\nOn Mon, Dec 14, 2026 Alice wrote:\n{}",
        "> Old quoted history line.\n".repeat(300)
    );
    provider
        .draft(DraftRequest {
            request_id: "req-cat-imp".to_string(),
            account_id: "acc-1".to_string(),
            thread_id: Some("thr-imp".to_string()),
            prompt: String::new(),
            thread_context: Some(long_quoted_tail),
            tone: Some(DraftTone::Concise),
            reply_mode: DraftReplyMode::Reply,
            to: vec!["Alice <alice@example.com>".to_string()],
            cc: vec![],
            subject: Some("Re: Q4 release".to_string()),
            self_address: Some("Alex <alex@example.com>".to_string()),
            category: Some("Important".to_string()),
            ..DraftRequest::default()
        })
        .await
        .expect("important auto-ghost draft succeeds");

    // 2) Explicit prompt in Forward mode with Newsletters category
    provider
        .draft(DraftRequest {
            request_id: "req-cat-news".to_string(),
            account_id: "acc-1".to_string(),
            thread_id: Some("thr-news".to_string()),
            prompt: "Share with the infra team".to_string(),
            thread_context: Some("SQLite WAL benchmark notes.".to_string()),
            tone: Some(DraftTone::Concise),
            reply_mode: DraftReplyMode::Forward,
            to: vec!["Infra <infra@example.com>".to_string()],
            cc: vec![],
            subject: Some("Fwd: Weekly Digest".to_string()),
            self_address: Some("Alex <alex@example.com>".to_string()),
            category: Some("Newsletters".to_string()),
            ..DraftRequest::default()
        })
        .await
        .expect("newsletter forward draft succeeds");

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 2);

    let first_body: serde_json::Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(first_body["max_tokens"], 240);
    let sys1 = first_body["messages"][0]["content"].as_str().unwrap();
    let usr1 = first_body["messages"][1]["content"].as_str().unwrap();
    assert!(sys1.contains("decisive, action-oriented"));
    assert!(usr1.contains("Category: Important"));
    assert!(usr1.contains("Can you approve the Q4 release checklist before 3pm?"));
    assert!(!usr1.contains("Old quoted history line."));
    assert!(usr1.chars().count() < 3_400);

    let second_body: serde_json::Value = serde_json::from_str(&reqs[1].body).unwrap();
    assert_eq!(second_body["max_tokens"], 512);
    let sys2 = second_body["messages"][0]["content"].as_str().unwrap();
    let usr2 = second_body["messages"][1]["content"].as_str().unwrap();
    assert!(sys2.contains("1-sentence sharing note"));
    assert!(usr2.contains("Category: Newsletters"));
    assert_eq!(first_body["reasoning_effort"], "none");
    assert!(sys1.contains("2–4 short sentences max"));
    assert!(second_body.get("reasoning_effort").is_none());
}

#[tokio::test]
async fn continuation_ghost_supports_compose_subject_only_typed_prefix_truncation_and_cleaning() {
    let (base_url, captured) = spawn_mock_server(vec![
        // 1) Compose continuation with subject only (no thread_context, no prompt, no typed_prefix)
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{ "message": { "content": "  Hi team, here is a quick update on Q4 planning.  " } }]
        })),
        // 2) Continuation with only typed_prefix (> 1,000 Unicode chars with trailing space)
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{ "message": { "content": "  for sending the revised timeline." } }]
        })),
        // 3) Continuation where model echoes code fence + markers + prefix without trailing space
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "message": {
                    "content": "```text\n<<<DRAFT_START>>>\nHi Alice, thanks<<<CURSOR>>> for the quick review.\n```"
                }
            }]
        })),
    ])
    .await;

    let db = Database::open_in_memory().expect("db");
    let provider = OpenAiCompatibleDraftProvider::new(
        "local",
        &base_url,
        "qwen4-35b-q4",
        None,
        Duration::from_secs(5),
        Arc::new(InMemorySecretStore::new()),
        sqlite_network_log_sink(db),
    )
    .expect("provider");

    // 0) Completely empty request is still rejected.
    let empty_err = provider
        .draft(DraftRequest {
            request_id: "req-empty".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect_err("empty continuation without subject or typed_prefix must fail");
    assert!(matches!(empty_err, HearthError::Provider { .. }));

    // 1) Subject-only compose continuation succeeds.
    let subject_only = provider
        .draft(DraftRequest {
            request_id: "req-compose-subj".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            subject: Some("Q4 planning sync".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect("compose continuation with subject only succeeds");
    assert_eq!(
        subject_only.body_text,
        "Hi team, here is a quick update on Q4 planning."
    );

    // 2) Typed-prefix-only continuation with > 1,000 UTF-8 chars and trailing space.
    let long_prefix = format!("{}café ☕ Thanks ", "x".repeat(1_050));
    let typed_only = provider
        .draft(DraftRequest {
            request_id: "req-typed-only".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            typed_prefix: Some(long_prefix),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect("continuation with typed_prefix only succeeds");
    // Trailing space in typed_prefix collapses duplicate leading spaces in continuation.
    assert_eq!(typed_only.body_text, "for sending the revised timeline.");

    // 3) Preserves needed leading space and strips code fence / sentinel markers.
    let cleaned = provider
        .draft(DraftRequest {
            request_id: "req-cleaned".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Reply,
            typed_prefix: Some("Hi Alice, thanks".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect("continuation cleaning succeeds");
    assert_eq!(cleaned.body_text, " for the quick review.");

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 3);

    let b0: serde_json::Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(b0["max_tokens"], 60);
    assert_eq!(b0["reasoning_effort"], "none");
    assert_eq!(b0["stop"], serde_json::json!(["\n\n"]));
    let sys0 = b0["messages"][0]["content"].as_str().unwrap();
    let usr0 = b0["messages"][1]["content"].as_str().unwrap();
    assert!(sys0.contains("Action: New email."));
    assert!(usr0.contains("Action: New email"));
    assert!(usr0.contains("Subject: Q4 planning sync"));
    assert!(usr0.contains("<<<DRAFT_START>>>\n<<<CURSOR>>>"));

    let b1: serde_json::Value = serde_json::from_str(&reqs[1].body).unwrap();
    let usr1 = b1["messages"][1]["content"].as_str().unwrap();
    let start_idx = usr1.find("<<<DRAFT_START>>>\n").unwrap() + "<<<DRAFT_START>>>\n".len();
    let after_start = &usr1[start_idx..];
    let end_rel = after_start.find("<<<CURSOR>>>").unwrap();
    let sent_tail = &after_start[..end_rel];
    assert_eq!(sent_tail.chars().count(), 1_000);
    assert!(sent_tail.ends_with("café ☕ Thanks "));
}

#[tokio::test]
async fn cloud_draft_without_api_key_makes_zero_http_requests_and_zero_network_logs() {
    let (local_fail_url, _local_captured) =
        spawn_mock_server(vec![MockHttpResponse::status("500 Internal Server Error", "{}")]).await;
    let (cloud_loopback_url, cloud_captured) = spawn_mock_server(vec![MockHttpResponse::ok_json(
        serde_json::json!({
            "id": "chatcmpl-cloud-1",
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": "Sounds great, Tuesday at 10am works for me."
                }
            }]
        }),
    )])
    .await;

    let parsed_cloud_loopback = url::Url::parse(&cloud_loopback_url).expect("parse mock url");
    let cloud_port = parsed_cloud_loopback.port().expect("mock port");
    let cloud_addr: std::net::SocketAddr = format!("127.0.0.1:{cloud_port}").parse().unwrap();
    let cloud_host_url = format!("http://api.cloud-draft.test:{cloud_port}/v1");

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = sqlite_network_log_sink(db.clone());

    // 1) Direct cloud provider with `keychain_item: None` -> 0 HTTP requests, 0 network logs.
    let direct_no_item = OpenAiCompatibleDraftProvider::with_http_builder(
        "cloud_direct",
        cloud_host_url.clone(),
        "gpt-4o-mini",
        None,
        Duration::from_secs(2),
        secrets.clone(),
        sink.clone(),
        reqwest::Client::builder().resolve("api.cloud-draft.test", cloud_addr),
    )
    .expect("build cloud provider");
    assert!(direct_no_item.privacy_badge().is_cloud);
    assert!(matches!(
        direct_no_item.draft(sample_draft_request(None)).await,
        Err(HearthError::SecretStore(_))
    ));
    assert_eq!(
        direct_no_item.health().await.expect("health").status,
        HealthStatus::Degraded
    );

    // 2) Active cloud router with missing key and whitespace-only key -> 0 HTTP requests, 0 logs.
    let cloud_active_cfg = AppConfig {
        privacy: PrivacyConfig {
            local_only_mode: false,
            ask_before_cloud_fallback: false,
            ..PrivacyConfig::default()
        },
        drafting: DraftingConfig {
            active: "cloud".to_string(),
            fallback: vec![],
            timeout_ms: 2_000,
            ask_before_cloud_fallback: false,
            auto_draft_on_reply: false,
            profiles: BTreeMap::from([(
                "cloud".to_string(),
                DraftProfile {
                    kind: DraftProfileKind::OpenaiCompatible,
                    base_url: Some(cloud_host_url.clone()),
                    model: Some("gpt-4o-mini".to_string()),
                    keychain_item: Some("hearth.cloud.draft".to_string()),
                },
            )]),
        },
        ..AppConfig::default()
    };

    let router_cloud = DraftRouter::from_config_with_builder(
        &cloud_active_cfg,
        secrets.clone(),
        sink.clone(),
        Arc::new(AllowCloudFallbackApprover),
        || reqwest::Client::builder().resolve("api.cloud-draft.test", cloud_addr),
    )
    .expect("cloud router");

    assert!(matches!(
        router_cloud.draft(sample_draft_request(None)).await,
        Err(HearthError::SecretStore(_))
    ));
    assert!(matches!(
        router_cloud
            .draft_with_profile("cloud", sample_draft_request(None))
            .await,
        Err(HearthError::SecretStore(_))
    ));
    assert_eq!(
        router_cloud.health_for("cloud").await.expect("health").status,
        HealthStatus::Unavailable
    );

    // Whitespace-only secret is also treated as missing.
    secrets
        .set_secret("hearth.cloud.draft", "   \n\t ")
        .expect("set blank secret");
    assert!(matches!(
        router_cloud.draft(sample_draft_request(None)).await,
        Err(HearthError::SecretStore(_))
    ));

    // 3) Failing local primary -> keyless cloud fallback (even with AllowCloudFallbackApprover):
    //    0 HTTP requests to cloud mock server and 0 cloud network_log entries.
    let fallback_cfg = AppConfig {
        privacy: PrivacyConfig {
            local_only_mode: false,
            ask_before_cloud_fallback: false,
            ..PrivacyConfig::default()
        },
        drafting: DraftingConfig {
            active: "local".to_string(),
            fallback: vec!["cloud".to_string()],
            timeout_ms: 2_000,
            ask_before_cloud_fallback: false,
            auto_draft_on_reply: false,
            profiles: BTreeMap::from([
                (
                    "local".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(local_fail_url),
                        model: Some("local-model".to_string()),
                        keychain_item: None,
                    },
                ),
                (
                    "cloud".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(cloud_host_url),
                        model: Some("gpt-4o-mini".to_string()),
                        keychain_item: Some("hearth.cloud.draft".to_string()),
                    },
                ),
            ]),
        },
        ..AppConfig::default()
    };

    let router_fb = DraftRouter::from_config_with_builder(
        &fallback_cfg,
        secrets.clone(),
        sink,
        Arc::new(AllowCloudFallbackApprover),
        || reqwest::Client::builder().resolve("api.cloud-draft.test", cloud_addr),
    )
    .expect("fallback router");
    assert!(matches!(
        router_fb.draft(sample_draft_request(None)).await,
        Err(HearthError::SecretStore(_))
    ));

    assert!(
        cloud_captured.lock().unwrap().is_empty(),
        "ZERO HTTP requests may hit cloud drafting host without an API key"
    );
    assert!(
        db.list_network_log(50)
            .unwrap()
            .iter()
            .all(|entry| entry.host != "api.cloud-draft.test"),
        "ZERO cloud network_log entries may be recorded without an API key"
    );

    // 4) Once user enters their own API key, drafting goes straight to the configured cloud provider.
    secrets
        .set_secret("hearth.cloud.draft", "user-own-draft-key")
        .expect("set valid secret");
    let resp = router_cloud
        .draft(sample_draft_request(Some(DraftTone::Concise)))
        .await
        .expect("authed cloud draft succeeds");
    assert!(resp.leaves_device);
    assert!(resp.body_text.contains("Tuesday at 10am"));

    let reqs = cloud_captured.lock().unwrap();
    assert_eq!(reqs.len(), 1);
    assert_eq!(
        reqs[0].headers.get("authorization").map(String::as_str),
        Some("Bearer user-own-draft-key")
    );
}

#[tokio::test]
async fn ac24_no_external_cloud_without_opt_in_when_local_ai_offline() {
    // Bind and immediately drop a loopback listener so the local AI port is guaranteed offline (connection refused).
    let closed_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let offline_local_addr = closed_listener.local_addr().expect("offline local addr");
    drop(closed_listener);
    let offline_local_url = format!("http://127.0.0.1:{}/v1", offline_local_addr.port());

    // Bind a mock External Cloud transport reachable via reqwest DNS override.
    let cloud_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock cloud listener");
    let cloud_addr = cloud_listener.local_addr().expect("cloud addr");
    let cloud_captured = Arc::new(Mutex::new(Vec::<String>::new()));
    let cloud_captured_task = Arc::clone(&cloud_captured);
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = cloud_listener.accept().await {
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            cloud_captured_task
                .lock()
                .expect("cloud capture lock")
                .push(String::from_utf8_lossy(&buf[..n]).to_string());
            let body = r#"{"choices":[{"message":{"content":"Cloud reply"}}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });
    let cloud_host = "api.external-cloud.example";
    let cloud_url = format!("http://{cloud_host}:{}/v1", cloud_addr.port());

    let db = Database::open_in_memory().expect("in-memory db");
    let mem_secrets = Arc::new(InMemorySecretStore::new());
    // Even if a cloud API key exists in the keychain, external cloud must NOT be called without opt-in.
    mem_secrets
        .set_secret("hearth.cloud.ac24", "synthetic-ac24-key")
        .expect("store synthetic cloud key");
    let secrets: Arc<dyn SecretStore> = mem_secrets;
    let sink = sqlite_network_log_sink(db.clone());

    let build_cfg = |local_only_mode: bool, ask_before_cloud_fallback: bool| AppConfig {
        privacy: PrivacyConfig {
            local_only_mode,
            ask_before_cloud_fallback,
            ..PrivacyConfig::default()
        },
        drafting: DraftingConfig {
            active: "local".to_string(),
            fallback: vec!["cloud".to_string()],
            timeout_ms: 1_500,
            ask_before_cloud_fallback,
            auto_draft_on_reply: true,
            profiles: BTreeMap::from([
                (
                    "local".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(offline_local_url.clone()),
                        model: Some("qwen2.5:7b".to_string()),
                        keychain_item: None,
                    },
                ),
                (
                    "cloud".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(cloud_url.clone()),
                        model: Some("gpt-4o-mini".to_string()),
                        keychain_item: Some("hearth.cloud.ac24".to_string()),
                    },
                ),
            ]),
        },
        ..AppConfig::default()
    };

    let ghost_req = DraftRequest {
        suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
        typed_prefix: Some("Thanks for the update, ".to_string()),
        ..sample_draft_request(None)
    };
    let rewrite_req = DraftRequest {
        prompt: "Shorten this paragraph".to_string(),
        ..sample_draft_request(Some(DraftTone::Concise))
    };

    // Case 1: local_only_mode = true (default privacy posture) with offline local AI.
    // Even with AllowCloudFallbackApprover, local_only_mode blocks External Cloud completely.
    let local_only_cfg = build_cfg(true, true);
    let local_only_router = DraftRouter::from_config_with_builder(
        &local_only_cfg,
        Arc::clone(&secrets),
        Arc::clone(&sink),
        Arc::new(AllowCloudFallbackApprover),
        || reqwest::Client::builder().resolve(cloud_host, cloud_addr),
    )
    .expect("build local-only router");

    for req in [sample_draft_request(None), ghost_req.clone(), rewrite_req.clone()] {
        let err = local_only_router
            .draft(req)
            .await
            .expect_err("offline local AI in local-only mode must fail without calling External Cloud");
        assert!(matches!(err, HearthError::ApprovalRequired(_)));
    }

    // Case 2: local_only_mode = false, ask_before_cloud_fallback = true, default DenyCloudFallbackApprover (no opt-in).
    let no_opt_in_cfg = build_cfg(false, true);
    let no_opt_in_router = DraftRouter::from_config_with_builder(
        &no_opt_in_cfg,
        Arc::clone(&secrets),
        Arc::clone(&sink),
        Arc::new(DenyCloudFallbackApprover),
        || reqwest::Client::builder().resolve(cloud_host, cloud_addr),
    )
    .expect("build no-opt-in router");

    for req in [sample_draft_request(None), ghost_req, rewrite_req] {
        let err = no_opt_in_router
            .draft(req)
            .await
            .expect_err("offline local AI without cloud opt-in must fail without calling External Cloud");
        assert!(matches!(err, HearthError::ApprovalRequired(_)));
    }

    // Assert at BOTH transport and SQLite network_log levels:
    // ZERO requests reached the External Cloud transport, and ZERO log rows target External Cloud.
    assert!(
        cloud_captured.lock().expect("cloud capture lock").is_empty(),
        "ZERO HTTP requests may reach External Cloud without explicit opt-in when local AI is offline"
    );

    let entries = db.list_network_log(50).expect("list network_log");
    assert!(
        !entries.is_empty(),
        "local AI attempts should be recorded in network_log"
    );
    assert!(
        entries.iter().all(|entry| {
            entry.provider_id == "local"
                && entry.host == "127.0.0.1"
                && entry.host != cloud_host
                && entry.purpose == NetworkLogPurpose::Draft
        }),
        "only local loopback draft attempts may appear in network_log: {entries:?}"
    );
}

#[tokio::test]
async fn ghost_request_retries_without_reasoning_effort_and_stop_on_http_400_and_422() {
    let (base_url, captured) = spawn_mock_server(vec![
        // 1a) ContinuationGhost rejected with HTTP 400 for reasoning_effort/stop
        MockHttpResponse::status(
            "400 Bad Request",
            r#"{"error":{"message":"unknown parameter: reasoning_effort"}}"#,
        ),
        // 1b) Manual-aligned retry succeeds (and includes a trailing paragraph that must be trimmed)
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "message": {
                    "content": "for sending the schedule.\n\nLet me know if anything else comes up."
                }
            }]
        })),
        // 2a) InitialGhost rejected with HTTP 422
        MockHttpResponse::status(
            "422 Unprocessable Entity",
            r#"{"error":{"message":"reasoning_effort=none is unsupported"}}"#,
        ),
        // 2b) InitialGhost retry without reasoning_effort succeeds
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "message": {
                    "content": "Thanks for reaching out — Tuesday morning works for me."
                }
            }]
        })),
    ])
    .await;

    let db = Database::open_in_memory().expect("in-memory db");
    let provider = OpenAiCompatibleDraftProvider::new(
        "lan",
        &base_url,
        "qwen2.5:7b",
        None,
        Duration::from_secs(5),
        Arc::new(InMemorySecretStore::new()),
        sqlite_network_log_sink(db.clone()),
    )
    .expect("build provider");

    let cont_resp = provider
        .draft(DraftRequest {
            request_id: "req-cont-400".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            subject: Some("Project schedule".to_string()),
            typed_prefix: Some("Thanks ".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect("continuation ghost should succeed on compatibility retry");
    assert_eq!(cont_resp.body_text, "for sending the schedule.");

    let init_resp = provider
        .draft(DraftRequest {
            request_id: "req-init-422".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Reply,
            thread_context: Some("Can we meet Tuesday morning?".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::InitialGhost),
            ..DraftRequest::default()
        })
        .await
        .expect("initial ghost should succeed on compatibility retry");
    assert_eq!(
        init_resp.body_text,
        "Thanks for reaching out — Tuesday morning works for me."
    );

    let reqs = captured.lock().expect("capture lock");
    assert_eq!(reqs.len(), 4);

    // Attempt 1a sent ghost fields; attempt 1b stripped them and bumped max_tokens to 512.
    let b0: serde_json::Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(b0["reasoning_effort"], "none");
    assert_eq!(b0["stop"], serde_json::json!(["\n\n"]));
    assert_eq!(b0["max_tokens"], 60);

    let b1: serde_json::Value = serde_json::from_str(&reqs[1].body).unwrap();
    assert!(b1.get("reasoning_effort").is_none());
    assert!(b1.get("stop").is_none());
    assert_eq!(b1["max_tokens"], 512);

    // Attempt 2a sent reasoning_effort; attempt 2b omitted it.
    let b2: serde_json::Value = serde_json::from_str(&reqs[2].body).unwrap();
    assert_eq!(b2["reasoning_effort"], "none");
    assert_eq!(b2["max_tokens"], 240);

    let b3: serde_json::Value = serde_json::from_str(&reqs[3].body).unwrap();
    assert!(b3.get("reasoning_effort").is_none());
    assert!(b3.get("stop").is_none());
    assert_eq!(b3["max_tokens"], 512);

    // Every HTTP attempt (both failed and retried) is logged to network_log (Hard Rule #3).
    let logs = db.list_network_log(20).expect("network logs");
    assert_eq!(logs.len(), 4);
}

#[tokio::test]
async fn ghost_request_retries_with_manual_token_budget_when_reasoning_model_returns_empty_content() {
    let (base_url, captured) = spawn_mock_server(vec![
        // 1a) Reasoning model exhausts 60-token budget on hidden reasoning_content -> empty content
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "finish_reason": "length",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "reasoning_content": "Let me analyze the email context carefully..."
                }
            }]
        })),
        // 1b) Retry with 512 tokens returns <think>...</think> + actual continuation
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "finish_reason": "stop",
                "message": {
                    "role": "assistant",
                    "content": "<think>Quick check of tone.</think>\nfor the quick update.\n\nBest regards"
                }
            }]
        })),
        // 2a & 2b) Both attempts exhaust reasoning budget -> clear reasoning error
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "finish_reason": "length",
                "message": { "role": "assistant", "content": "<think>Still thinking..." }
            }]
        })),
        MockHttpResponse::ok_json(serde_json::json!({
            "choices": [{
                "finish_reason": "length",
                "message": { "role": "assistant", "content": "", "reasoning": "Still thinking..." }
            }]
        })),
    ])
    .await;

    let db = Database::open_in_memory().expect("in-memory db");
    let provider = OpenAiCompatibleDraftProvider::new(
        "lan",
        &base_url,
        "reasoning-local",
        None,
        Duration::from_secs(5),
        Arc::new(InMemorySecretStore::new()),
        sqlite_network_log_sink(db),
    )
    .expect("build provider");

    let recovered = provider
        .draft(DraftRequest {
            request_id: "req-reason-ok".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            subject: Some("Status".to_string()),
            typed_prefix: Some("Thanks ".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect("empty reasoning response should recover on 512-token retry");
    assert_eq!(recovered.body_text, "for the quick update.");

    let still_empty = provider
        .draft(DraftRequest {
            request_id: "req-reason-fail".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            subject: Some("Status".to_string()),
            typed_prefix: Some("Thanks ".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect_err("persistently empty reasoning output must fail clearly");
    let err_text = still_empty.to_string();
    assert!(
        err_text.contains("empty suggestion") && err_text.contains("reasoning"),
        "expected clear reasoning error, got: {err_text}"
    );

    let reqs = captured.lock().expect("capture lock");
    assert_eq!(reqs.len(), 4);
    let b0: serde_json::Value = serde_json::from_str(&reqs[0].body).unwrap();
    let b1: serde_json::Value = serde_json::from_str(&reqs[1].body).unwrap();
    assert_eq!(b0["max_tokens"], 60);
    assert_eq!(b1["max_tokens"], 512);
    assert!(b1.get("reasoning_effort").is_none());
    assert!(b1.get("stop").is_none());
}

#[tokio::test]
async fn ghost_router_never_falls_back_to_external_cloud_even_when_cloud_fallback_allowed() {
    let (local_fail_url, _local_captured) = spawn_mock_server(vec![
        MockHttpResponse::status("500 Internal Server Error", "{}"),
        MockHttpResponse::status("500 Internal Server Error", "{}"),
        MockHttpResponse::status("500 Internal Server Error", "{}"),
    ])
    .await;

    let (cloud_loopback_url, cloud_captured) = spawn_mock_server(vec![MockHttpResponse::ok_json(
        serde_json::json!({
            "choices": [{ "message": { "content": "Cloud manual draft response." } }]
        }),
    )])
    .await;
    let parsed_cloud = url::Url::parse(&cloud_loopback_url).expect("parse cloud mock");
    let cloud_port = parsed_cloud.port().expect("cloud port");
    let cloud_addr: std::net::SocketAddr = format!("127.0.0.1:{cloud_port}").parse().unwrap();
    let cloud_host = "api.cloud-fallback.example";
    let cloud_url = format!("http://{cloud_host}:{cloud_port}/v1");

    let db = Database::open_in_memory().expect("in-memory db");
    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret("hearth.cloud.test", "synthetic-cloud-key")
        .expect("store secret");

    let cfg = AppConfig {
        privacy: PrivacyConfig {
            local_only_mode: false,
            ask_before_cloud_fallback: false,
            ..PrivacyConfig::default()
        },
        drafting: DraftingConfig {
            active: "local".to_string(),
            fallback: vec!["cloud".to_string()],
            timeout_ms: 2_000,
            ask_before_cloud_fallback: false,
            auto_draft_on_reply: true,
            profiles: BTreeMap::from([
                (
                    "local".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(local_fail_url),
                        model: Some("local-model".to_string()),
                        keychain_item: None,
                    },
                ),
                (
                    "cloud".to_string(),
                    DraftProfile {
                        kind: DraftProfileKind::OpenaiCompatible,
                        base_url: Some(cloud_url),
                        model: Some("gpt-4o-mini".to_string()),
                        keychain_item: Some("hearth.cloud.test".to_string()),
                    },
                ),
            ]),
        },
        ..AppConfig::default()
    };

    let router = DraftRouter::from_config_with_builder(
        &cfg,
        secrets,
        sqlite_network_log_sink(db),
        Arc::new(AllowCloudFallbackApprover),
        || reqwest::Client::builder().resolve(cloud_host, cloud_addr),
    )
    .expect("build router");

    // Both ContinuationGhost and InitialGhost MUST refuse cloud fallback.
    let cont_err = router
        .draft(DraftRequest {
            request_id: "req-ghost-cont".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            typed_prefix: Some("Thanks ".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        })
        .await
        .expect_err("continuation ghost must not fall back to cloud");
    assert!(matches!(cont_err, HearthError::ApprovalRequired(_)));

    let init_err = router
        .draft(DraftRequest {
            request_id: "req-ghost-init".to_string(),
            account_id: "acc-1".to_string(),
            reply_mode: DraftReplyMode::Reply,
            thread_context: Some("Can we sync tomorrow?".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::InitialGhost),
            ..DraftRequest::default()
        })
        .await
        .expect_err("initial ghost must not fall back to cloud");
    assert!(matches!(init_err, HearthError::ApprovalRequired(_)));

    assert!(
        cloud_captured.lock().expect("cloud capture").is_empty(),
        "ZERO ghost requests may fall back to an external cloud endpoint"
    );

    // Manual (Ctrl+J) still uses configured fallback when approved and allowed.
    let manual_resp = router
        .draft(DraftRequest {
            request_id: "req-manual-fb".to_string(),
            account_id: "acc-1".to_string(),
            prompt: "Write a short reply".to_string(),
            suggestion_kind: Some(DraftSuggestionKind::Manual),
            ..DraftRequest::default()
        })
        .await
        .expect("manual draft may still use approved cloud fallback");
    assert_eq!(manual_resp.body_text, "Cloud manual draft response.");
    assert_eq!(cloud_captured.lock().expect("cloud capture").len(), 1);
}
