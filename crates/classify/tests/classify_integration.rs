use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hearth_classify::{
    apply_bulk_guard, label_criterion_description, privacy_badge_for_url, ClassificationMode,
    ClassificationOutcome, ClassificationSource, ClassifierRouter, ClassifyError,
    ClassifyThreadOptions, CloudFallbackPrompt, CompareReport, FnCloudFallbackApprover,
    InMemoryCompareTelemetrySink, JevCompatibleProvider, JevProvider, LogprobProvider, OffProvider,
    RuleEvalOptions, RuleInput, SenderRuleSpec, CAT_FORUMS, CAT_NEEDS_REPLY, CAT_NOTIFICATIONS,
    CAT_PRIMARY, CAT_PROMOTIONS, CAT_RECEIPTS, CAT_SECURITY, CAT_SHIPPING, CAT_SOCIAL, CAT_SPAM,
    CAT_UPDATES, DEFAULT_JEV_SYSTEMONE_PATH, FALLBACK_MODEL_LABELS, UPDATES_SUB_LABELS,
};
use hearth_core::{
    AppConfig, ClassifierCompareConfig, ClassifierConfig, ClassifierProfile,
    ClassifierProfileKind, Database, DecisionProvider, DecisionRequest, DecisionTaskKind,
    HealthStatus, HearthError, InMemorySecretStore, NetworkLogPurpose, PrivacyConfig,
    PrivacyScope, SecretStore,
};
use reqwest::Client;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: String,
}

#[derive(Clone)]
struct MockResponseSpec {
    status: u16,
    body: String,
    delay: Duration,
    location: Option<String>,
}

impl MockResponseSpec {
    fn json(status: u16, val: Value) -> Self {
        Self {
            status,
            body: val.to_string(),
            delay: Duration::ZERO,
            location: None,
        }
    }

    fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

struct MockServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<RecordedHttpRequest>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl MockServer {
    async fn start<F>(handler: F) -> Self
    where
        F: Fn(&RecordedHttpRequest) -> MockResponseSpec + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock tcp listener");
        let addr = listener.local_addr().expect("mock local_addr");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_clone = Arc::clone(&requests);
        let handler = Arc::new(handler);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let reqs = Arc::clone(&reqs_clone);
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let Some(parsed) = read_http_request(&mut stream).await else {
                        return;
                    };
                    reqs.lock().unwrap().push(parsed.clone());
                    let resp = handler(&parsed);
                    if !resp.delay.is_zero() {
                        tokio::time::sleep(resp.delay).await;
                    }
                    let reason = match resp.status {
                        200 => "OK",
                        401 => "Unauthorized",
                        404 => "Not Found",
                        429 => "Too Many Requests",
                        500 => "Internal Server Error",
                        503 => "Service Unavailable",
                        _ => "Status",
                    };
                    let location = resp.location.map(|url| format!("Location: {url}\r\n")).unwrap_or_default();
                    let raw = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{location}Connection: close\r\n\r\n{}",
                        resp.status,
                        reason,
                        resp.body.len(),
                        resp.body
                    );
                    let _ = stream.write_all(raw.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        Self {
            addr,
            requests,
            handle,
        }
    }

    fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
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

    let headers_raw = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = headers_raw.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut content_length = 0usize;
    let mut authorization = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name_lower = name.trim().to_ascii_lowercase();
            let val = value.trim().to_string();
            if name_lower == "content-length" {
                content_length = val.parse().unwrap_or(0);
            } else if name_lower == "authorization" {
                authorization = Some(val);
            }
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
    let body = String::from_utf8_lossy(&buf[header_end..body_end]).to_string();

    Some(RecordedHttpRequest {
        method,
        path,
        authorization,
        body,
    })
}

fn sample_request(id: &str) -> DecisionRequest {
    DecisionRequest {
        request_id: id.to_string(),
        task: DecisionTaskKind::Choice,
        question: "Which inbox category fits this email?".to_string(),
        input_text: "From: billing@example.invalid\nSubject: Synthetic Invoice #1042".to_string(),
        labels: vec![
            "important".to_string(),
            "needs-reply".to_string(),
            "newsletters".to_string(),
            "receipts".to_string(),
            "notifications".to_string(),
        ],
        context: None,
    }
}

fn client_with_cloud_alias(host: &str, addr: SocketAddr) -> reqwest::ClientBuilder {
    Client::builder().resolve(host, addr)
}

fn base_config(active: &str, fallback: Vec<&str>, profiles: Vec<(&str, ClassifierProfile)>) -> AppConfig {
    let mut map = BTreeMap::new();
    for (k, v) in profiles {
        map.insert(k.to_string(), v);
    }
    AppConfig {
        classifier: ClassifierConfig {
            active: active.to_string(),
            fallback: fallback.into_iter().map(ToString::to_string).collect(),
            timeout_ms: 1500,
            min_confidence: 0.6,
            ask_before_cloud_fallback: true,
            compare: None,
            profiles: map,
        },
        privacy: PrivacyConfig {
            local_only_mode: false,
            ask_before_cloud_fallback: true,
            ..PrivacyConfig::default()
        },
        ..AppConfig::default()
    }
}

#[tokio::test]
async fn jev_sends_bearer_auth_sets_leaves_device_and_writes_network_log() {
    let server = MockServer::start(|req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/models") => MockResponseSpec::json(
            200,
            json!({ "models": [{ "id": "jev-latest" }] }),
        ),
        ("POST", "/v1/systemone") => MockResponseSpec::json(
            200,
            json!({
                "model": "jev-1.13.0",
                "answers": {
                    "category": {
                        "type": "choice",
                        "choice": "receipts",
                        "probabilities": {
                            "receipts": 0.94,
                            "notifications": 0.06
                        },
                        "confidence": 0.94
                    }
                }
            }),
        ),
        _ => MockResponseSpec::json(404, json!({ "error": "not found" })),
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret("hearth.jev", "synthetic-jev-token")
        .unwrap();
    let db = Database::open_in_memory().unwrap();

    // `api.jev.test` resolves to `server.addr`, while URL privacy badge classifies it strictly as external cloud.
    let cloud_url = format!("http://api.jev.test:{}", server.addr.port());
    let cfg = base_config(
        "jev",
        vec![],
        vec![(
            "jev",
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: Some(cloud_url),
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        )],
    );

    let router = ClassifierRouter::from_database(cfg, secrets, db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", server.addr))
        .unwrap();

    let health = router.test_connection("jev").await.unwrap();
    assert_eq!(health.status, HealthStatus::Healthy);

    let outcome: ClassificationOutcome = router.classify(sample_request("req-jev-1")).await.unwrap();
    assert_eq!(outcome.response.label.as_deref(), Some("receipts"));
    assert!((outcome.response.confidence - 0.94).abs() < 1e-6);
    assert!(outcome.response.leaves_device);
    assert_eq!(outcome.assigned_category.as_deref(), Some("receipts"));
    assert_eq!(outcome.privacy_badge.scope, PrivacyScope::ExternalHost);
    assert!(outcome.privacy_badge.is_cloud);

    let reqs = server.requests();
    assert!(reqs.len() >= 2);
    assert_eq!(reqs[0].method, "GET");
    assert_eq!(reqs[0].path, "/v1/models");
    assert_eq!(
        reqs[0].authorization.as_deref(),
        Some("Bearer synthetic-jev-token")
    );
    let post_req = reqs.iter().rev().find(|r| r.method == "POST").unwrap();
    assert_eq!(post_req.path, "/v1/systemone");
    assert_eq!(
        post_req.authorization.as_deref(),
        Some("Bearer synthetic-jev-token")
    );
    let sent_json: serde_json::Value = serde_json::from_str(&post_req.body).unwrap();
    assert_eq!(sent_json["model"], "jev-latest");
    assert!(sent_json["state"].is_string());
    assert_eq!(sent_json["questions"]["category"]["type"], "choice");
    assert!(sent_json["questions"]["category"]["criteria"]["receipts"].is_string());

    let logs = db.list_network_log(10).unwrap();
    assert!(logs.iter().any(|l| l.method == "GET" && l.path == "/v1/models"));
    let post_log = logs.iter().find(|l| l.method == "POST").unwrap();
    assert_eq!(post_log.purpose, NetworkLogPurpose::Classify);
    assert_eq!(post_log.provider_id, "jev");
    assert_eq!(post_log.host, "api.jev.test");
    assert_eq!(post_log.path, "/v1/systemone");
    assert_eq!(post_log.status_code, Some(200));
    assert!(post_log.bytes_sent > 0);
    assert!(post_log.bytes_received > 0);
    assert_eq!(post_log.error, None);
}

#[tokio::test]
async fn jev_supports_configurable_systemone_path_and_requires_secret() {
    let server = MockServer::start(|req| match req.path.as_str() {
        "/v1/systemone" => MockResponseSpec::json(
            200,
            json!({
                "label": "important",
                "confidence": 0.88,
                "scores": { "important": 0.88, "notifications": 0.12 }
            }),
        ),
        _ => MockResponseSpec::json(404, json!({})),
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = Arc::new(hearth_classify::InMemoryNetworkLogSink::new());

    let cloud_url = format!("http://api.jev.test:{}", server.addr.port());
    let provider = JevProvider::with_http_builder(
        "jev-sys1",
        Some(cloud_url),
        None,
        Some("hearth.jev".to_string()),
        secrets.clone(),
        sink.clone(),
        client_with_cloud_alias("api.jev.test", server.addr),
    )
    .unwrap()
    .with_decide_path(DEFAULT_JEV_SYSTEMONE_PATH);

    assert!(provider.leaves_device());
    // Missing secret fails cleanly before HTTP call.
    let err = provider.decide(sample_request("r-missing")).await.unwrap_err();
    assert!(matches!(err, HearthError::SecretStore(_)));
    assert!(server.requests().is_empty());

    secrets.set_secret("hearth.jev", "synthetic-sys1").unwrap();
    let resp = provider.decide(sample_request("r-ok")).await.unwrap();
    assert_eq!(resp.label.as_deref(), Some("important"));
    assert!(resp.leaves_device);
    assert_eq!(server.requests()[0].path, "/v1/systemone");
    assert_eq!(sink.entries().unwrap().len(), 1);
}

#[tokio::test]
async fn jev_compatible_hits_systemone_on_loopback_and_parses_wrappers() {
    let server = MockServer::start(|req| match req.path.as_str() {
        "/v1/systemone" => MockResponseSpec::json(
            200,
            json!({
                "label": "newsletters",
                "confidence": 0.85,
                "scores": [{ "label": "newsletters", "probability": 0.85 }]
            }),
        ),
        "/v1/chat/completions" => MockResponseSpec::json(
            200,
            json!({
                "model": "qwen2.5",
                "choices": [{
                    "message": {
                        "role": "assistant",
                        "content": "```json\n{\"label\": \"receipts\", \"confidence\": 0.91}\n```"
                    }
                }]
            }),
        ),
        "/api/chat" => MockResponseSpec::json(
            200,
            json!({
                "model": "clef-flash",
                "message": {
                    "role": "assistant",
                    "content": "{\"label\": \"needs-reply\", \"confidence\": 0.77}"
                },
                "done": true
            }),
        ),
        _ => MockResponseSpec::json(404, json!({})),
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();

    let cfg = base_config(
        "local",
        vec![],
        vec![(
            "local",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(server.base_url()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        )],
    );

    let router = ClassifierRouter::from_database(cfg, secrets.clone(), db.clone()).unwrap();
    let outcome = router.classify(sample_request("req-compat-1")).await.unwrap();
    assert!(!outcome.response.leaves_device);
    assert!(!outcome.privacy_badge.is_cloud);
    assert_eq!(outcome.privacy_badge.scope, PrivacyScope::OnThisMac);
    assert_eq!(outcome.response.label.as_deref(), Some("newsletters"));
    assert_eq!(outcome.assigned_category.as_deref(), Some("newsletters"));

    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].path, "/v1/systemone");
    assert_eq!(reqs[0].authorization, None);

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].host, "127.0.0.1");
    assert_eq!(logs[0].path, "/v1/systemone");
    assert_eq!(logs[0].status_code, Some(200));

    // Also test OpenAI & Ollama wrappers directly on JevCompatibleProvider.
    let sink = Arc::new(hearth_classify::InMemoryNetworkLogSink::new());
    let openai_compat = JevCompatibleProvider::new(
        "openai-local",
        server.base_url(),
        Some("qwen2.5".to_string()),
        None,
        secrets.clone(),
        sink.clone(),
    )
    .unwrap()
    .with_decide_path("/v1/chat/completions");
    let openai_resp = openai_compat
        .decide(sample_request("req-openai"))
        .await
        .unwrap();
    assert_eq!(openai_resp.label.as_deref(), Some("receipts"));
    assert!((openai_resp.confidence - 0.91).abs() < 1e-6);

    let ollama_compat = JevCompatibleProvider::new(
        "ollama-local",
        server.base_url(),
        Some("clef-flash".to_string()),
        None,
        secrets,
        sink.clone(),
    )
    .unwrap()
    .with_decide_path("/api/chat");
    let ollama_resp = ollama_compat
        .decide(sample_request("req-ollama"))
        .await
        .unwrap();
    assert_eq!(ollama_resp.label.as_deref(), Some("needs-reply"));
    assert!(!ollama_resp.leaves_device);
    assert_eq!(sink.entries().unwrap().len(), 2);

    // Privacy badge from LAN URL must compute leaves_device = true, is_cloud = false.
    let lan_badge = privacy_badge_for_url("http://studio.local:8081").unwrap();
    assert!(lan_badge.leaves_device);
    assert!(!lan_badge.is_cloud);
    let rfc1918_url = format!("http://{}:8081", std::net::Ipv4Addr::new(10, 0, 0, 5));
    let rfc1918_badge = privacy_badge_for_url(&rfc1918_url).unwrap();
    assert!(rfc1918_badge.leaves_device);
    assert!(!rfc1918_badge.is_cloud);
}

#[tokio::test]
async fn off_and_logprob_providers_behave_per_contract() {
    let off = OffProvider::new();
    assert!(!off.leaves_device());
    let health = off.health().await.unwrap();
    assert_eq!(health.status, HealthStatus::Disabled);

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let cfg = base_config(
        "off",
        vec![],
        vec![(
            "off",
            ClassifierProfile {
                kind: ClassifierProfileKind::Off,
                base_url: None,
                model: None,
                keychain_item: None,
            },
        )],
    );
    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();
    let outcome = router.classify(sample_request("req-off")).await.unwrap();
    assert!(!outcome.response.leaves_device);
    assert_eq!(outcome.assigned_category, None);
    assert!(db.list_network_log(10).unwrap().is_empty());

    let tc_health = router.test_connection("off").await.unwrap();
    assert_eq!(tc_health.status, HealthStatus::Disabled);

    let logprob = LogprobProvider::default();
    let err = logprob.decide(sample_request("req-lp")).await.unwrap_err();
    assert!(matches!(err, HearthError::Unsupported(_)));
}

#[tokio::test]
async fn fallback_triggers_on_500_and_logs_both_requests() {
    let failing_primary =
        MockServer::start(|_| MockResponseSpec::json(500, json!({ "error": "boom" }))).await;
    let healthy_fallback = MockServer::start(|_| {
        MockResponseSpec::json(
            200,
            json!({
                "label": "important",
                "confidence": 0.92,
                "scores": [{ "label": "important", "probability": 0.92 }]
            }),
        )
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();

    let cfg = base_config(
        "primary",
        vec!["backup"],
        vec![
            (
                "primary",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(failing_primary.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "backup",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(healthy_fallback.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
        ],
    );

    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();
    let outcome = router.classify(sample_request("req-fb-500")).await.unwrap();
    assert!(outcome.used_fallback);
    assert_eq!(outcome.attempted_profiles, vec!["primary", "backup"]);
    assert_eq!(outcome.response.provider_id, "backup");
    assert_eq!(outcome.assigned_category.as_deref(), Some("important"));

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    let primary_log = logs.iter().find(|l| l.provider_id == "primary").unwrap();
    assert_eq!(primary_log.status_code, Some(500));
    assert!(primary_log.error.is_some());
    let backup_log = logs.iter().find(|l| l.provider_id == "backup").unwrap();
    assert_eq!(backup_log.status_code, Some(200));
    assert_eq!(backup_log.error, None);
}

#[tokio::test]
async fn redirect_is_logged_and_triggers_fallback_without_contacting_target() {
    let target = MockServer::start(|_| MockResponseSpec::json(200, json!({}))).await;
    let target_url = target.base_url();
    let failing_primary = MockServer::start(move |_| MockResponseSpec {
        location: Some(target_url.clone()),
        ..MockResponseSpec::json(307, json!({}))
    })
    .await;
    let healthy_fallback = MockServer::start(|_| {
        MockResponseSpec::json(
            200,
            json!({
                "label": "important",
                "confidence": 0.92,
                "scores": [{ "label": "important", "probability": 0.92 }]
            }),
        )
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();

    let cfg = base_config(
        "primary",
        vec!["backup"],
        vec![
            (
                "primary",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(failing_primary.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "backup",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(healthy_fallback.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
        ],
    );

    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();
    let outcome = router.classify(sample_request("req-fb-redirect")).await.unwrap();
    assert!(outcome.used_fallback);
    assert_eq!(outcome.attempted_profiles, vec!["primary", "backup"]);
    assert_eq!(outcome.response.provider_id, "backup");
    assert_eq!(outcome.assigned_category.as_deref(), Some("important"));

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    let primary_log = logs.iter().find(|l| l.provider_id == "primary").unwrap();
    assert_eq!(primary_log.status_code, Some(307));
    assert_eq!(primary_log.host, "127.0.0.1");
    assert_eq!(
        primary_log.error.as_deref(),
        Some("HTTP 307 redirect was not followed")
    );
    assert!(target.requests().is_empty());
    let backup_log = logs.iter().find(|l| l.provider_id == "backup").unwrap();
    assert_eq!(backup_log.status_code, Some(200));
    assert_eq!(backup_log.error, None);
}

#[tokio::test]
async fn fallback_triggers_on_timeout_and_records_timeout_in_network_log() {
    let slow_primary = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "important", "confidence": 0.9 }))
            .with_delay(Duration::from_millis(300))
    })
    .await;
    let fast_fallback = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "receipts", "confidence": 0.88 }))
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();

    let mut cfg = base_config(
        "slow",
        vec!["fast"],
        vec![
            (
                "slow",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(slow_primary.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "fast",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(fast_fallback.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
        ],
    );
    cfg.classifier.timeout_ms = 50;

    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();
    let outcome = router.classify(sample_request("req-timeout")).await.unwrap();
    assert!(outcome.used_fallback);
    assert_eq!(outcome.response.provider_id, "fast");
    assert_eq!(outcome.assigned_category.as_deref(), Some("receipts"));

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    let slow_log = logs.iter().find(|l| l.provider_id == "slow").unwrap();
    assert_eq!(slow_log.status_code, None);
    assert!(slow_log.error.as_deref().unwrap_or("").contains("timed out"));
    let fast_log = logs.iter().find(|l| l.provider_id == "fast").unwrap();
    assert_eq!(fast_log.status_code, Some(200));
}

#[tokio::test]
async fn min_confidence_threshold_controls_assigned_category() {
    let server = MockServer::start(|req| {
        if req.body.contains("low-conf") {
            MockResponseSpec::json(200, json!({ "label": "receipts", "confidence": 0.59 }))
        } else {
            MockResponseSpec::json(200, json!({ "label": "receipts", "confidence": 0.60 }))
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let cfg = base_config(
        "local",
        vec![],
        vec![(
            "local",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(server.base_url()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        )],
    );

    let router = ClassifierRouter::from_database(cfg, secrets, db).unwrap();

    let mut low_req = sample_request("req-low");
    low_req.input_text = "low-conf".to_string();
    let low_outcome = router.classify(low_req).await.unwrap();
    assert_eq!(low_outcome.response.label.as_deref(), Some("receipts"));
    assert_eq!(low_outcome.assigned_category, None);

    let mut ok_req = sample_request("req-ok");
    ok_req.input_text = "high-conf".to_string();
    let ok_outcome = router.classify(ok_req).await.unwrap();
    assert_eq!(ok_outcome.assigned_category.as_deref(), Some("receipts"));
}

#[tokio::test]
async fn local_only_mode_blocks_cloud_profile_before_any_network_call() {
    let cloud_server = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "receipts", "confidence": 0.99 }))
    })
    .await;
    let failing_local =
        MockServer::start(|_| MockResponseSpec::json(500, json!({ "error": "down" }))).await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.jev", "synthetic-tok").unwrap();
    let db = Database::open_in_memory().unwrap();

    let cloud_url = format!("http://api.jev.test:{}", cloud_server.addr.port());
    let mut cfg = base_config(
        "jev",
        vec![],
        vec![(
            "jev",
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: Some(cloud_url.clone()),
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        )],
    );
    cfg.privacy.local_only_mode = true;

    let router = ClassifierRouter::from_database(cfg, secrets.clone(), db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap();

    let err = router.classify(sample_request("req-local-only-1")).await.unwrap_err();
    assert!(matches!(
        err,
        ClassifyError::LocalOnlyModeBlocked { ref profile_id, ref host }
            if profile_id == "jev" && host == "api.jev.test"
    ));
    assert!(cloud_server.requests().is_empty());
    assert!(db.list_network_log(10).unwrap().is_empty());

    // Also verify cloud fallback is blocked in `local_only_mode` when local primary fails.
    let mut fallback_cfg = base_config(
        "local",
        vec!["jev"],
        vec![
            (
                "local",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(failing_local.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "jev",
                ClassifierProfile {
                    kind: ClassifierProfileKind::Jev,
                    base_url: Some(cloud_url),
                    model: Some("jev-latest".to_string()),
                    keychain_item: Some("hearth.jev".to_string()),
                },
            ),
        ],
    );
    fallback_cfg.privacy.local_only_mode = true;

    let router2 = ClassifierRouter::from_database(fallback_cfg, secrets, db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap();
    let err2 = router2
        .classify(sample_request("req-local-only-2"))
        .await
        .unwrap_err();
    assert!(matches!(err2, ClassifyError::LocalOnlyModeBlocked { .. }));
    assert!(cloud_server.requests().is_empty());
    assert_eq!(db.list_network_log(10).unwrap().len(), 1);
}

#[tokio::test]
async fn ask_before_cloud_fallback_blocks_unapproved_and_logs_user_approved_when_approved() {
    let failing_local =
        MockServer::start(|_| MockResponseSpec::json(500, json!({ "error": "down" }))).await;
    let cloud_server = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "important", "confidence": 0.93 }))
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.jev", "synthetic-tok").unwrap();
    let db = Database::open_in_memory().unwrap();

    let cloud_url = format!("http://api.jev.test:{}", cloud_server.addr.port());
    let cfg = base_config(
        "local",
        vec!["jev"],
        vec![
            (
                "local",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(failing_local.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "jev",
                ClassifierProfile {
                    kind: ClassifierProfileKind::Jev,
                    base_url: Some(cloud_url),
                    model: Some("jev-latest".to_string()),
                    keychain_item: Some("hearth.jev".to_string()),
                },
            ),
        ],
    );

    // 1. Default approver denies -> structured CloudFallbackApprovalRequired, 0 cloud requests.
    let router_deny = ClassifierRouter::from_database(cfg.clone(), secrets.clone(), db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap();

    let deny_err = router_deny
        .classify(sample_request("req-cloud-deny"))
        .await
        .unwrap_err();
    assert!(matches!(
        deny_err,
        ClassifyError::CloudFallbackApprovalRequired { ref profile_id, ref host }
            if profile_id == "jev" && host == "api.jev.test"
    ));
    assert!(cloud_server.requests().is_empty());

    // 2. Approver grants permission -> cloud fallback runs and logs `user_approved = true`.
    let seen_prompt = Arc::new(Mutex::new(None::<CloudFallbackPrompt>));
    let seen_prompt_clone = Arc::clone(&seen_prompt);
    let approver = Arc::new(FnCloudFallbackApprover::new(move |prompt| {
        *seen_prompt_clone.lock().unwrap() = Some(prompt.clone());
        true
    }));

    let router_allow = ClassifierRouter::from_database(cfg, secrets, db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap()
        .with_cloud_fallback_approver(approver);

    let outcome = router_allow
        .classify(sample_request("req-cloud-allow"))
        .await
        .unwrap();
    assert!(outcome.used_fallback);
    assert_eq!(outcome.assigned_category.as_deref(), Some("important"));

    let prompt = seen_prompt.lock().unwrap().clone().unwrap();
    assert_eq!(prompt.active_profile_id, "local");
    assert_eq!(prompt.fallback_profile_id, "jev");
    assert_eq!(prompt.host, "api.jev.test");

    assert_eq!(cloud_server.requests().len(), 1);
    let logs = db.list_network_log(10).unwrap();
    let jev_log = logs.iter().find(|l| l.provider_id == "jev").unwrap();
    assert!(jev_log.user_approved);
    assert_eq!(jev_log.status_code, Some(200));
}

#[tokio::test]
async fn compare_mode_runs_both_profiles_reports_agreement_latencies_and_logs_both() {
    let primary_srv = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "receipts", "confidence": 0.91 }))
            .with_delay(Duration::from_millis(5))
    })
    .await;
    let secondary_srv = MockServer::start(|req| {
        if req.body.contains("disagree") {
            MockResponseSpec::json(200, json!({ "label": "important", "confidence": 0.82 }))
                .with_delay(Duration::from_millis(25))
        } else {
            MockResponseSpec::json(200, json!({ "label": "receipts", "confidence": 0.87 }))
                .with_delay(Duration::from_millis(25))
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let compare_sink = Arc::new(InMemoryCompareTelemetrySink::new());

    let mut cfg = base_config(
        "primary",
        vec![],
        vec![
            (
                "primary",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(primary_srv.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "secondary",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(secondary_srv.base_url()),
                    model: Some("clef-alt".to_string()),
                    keychain_item: None,
                },
            ),
        ],
    );
    cfg.classifier.compare = Some(ClassifierCompareConfig {
        enabled: true,
        primary: "primary".to_string(),
        secondary: "secondary".to_string(),
    });

    let router = ClassifierRouter::from_database(cfg, secrets, db.clone())
        .unwrap()
        .with_compare_telemetry_sink(compare_sink.clone());

    assert!(router.is_compare_enabled());

    let agree_report: CompareReport = router.compare(sample_request("cmp-agree")).await.unwrap();
    assert!(agree_report.agreed);
    assert_eq!(agree_report.primary_response.label.as_deref(), Some("receipts"));
    assert_eq!(agree_report.secondary_response.label.as_deref(), Some("receipts"));
    assert!(agree_report.secondary_latency_ms >= agree_report.primary_latency_ms);
    assert_eq!(
        agree_report.latency_delta_ms,
        agree_report.secondary_latency_ms as i64 - agree_report.primary_latency_ms as i64
    );

    let mut disagree_req = sample_request("cmp-disagree");
    disagree_req.input_text = "disagree case".to_string();
    let disagree_report = router.compare(disagree_req).await.unwrap();
    assert!(!disagree_report.agreed);
    assert_eq!(disagree_report.primary_response.label.as_deref(), Some("receipts"));
    assert_eq!(disagree_report.secondary_response.label.as_deref(), Some("important"));

    let telemetry = compare_sink.events();
    assert_eq!(telemetry.len(), 2);
    assert!(telemetry[0].agreed);
    assert!(!telemetry[1].agreed);

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 4);
    assert_eq!(
        logs.iter().filter(|l| l.provider_id == "primary").count(),
        2
    );
    assert_eq!(
        logs.iter().filter(|l| l.provider_id == "secondary").count(),
        2
    );
}

#[tokio::test]
async fn test_connection_checks_health_and_sample_decision_and_logs_both() {
    let server = MockServer::start(|req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/health") => MockResponseSpec::json(200, json!({ "status": "ok" })),
        ("POST", "/v1/systemone") => MockResponseSpec::json(
            200,
            json!({
                "label": "receipts",
                "confidence": 0.95,
                "scores": [{ "label": "receipts", "probability": 0.95 }]
            }),
        ),
        _ => MockResponseSpec::json(404, json!({})),
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let cfg = base_config(
        "local",
        vec![],
        vec![(
            "local",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(server.base_url()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        )],
    );

    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();
    let report = router.test_connection_detailed("local").await.unwrap();
    assert_eq!(report.health.status, HealthStatus::Healthy);
    assert!(report.health.latency_ms.is_some());
    assert!(report
        .health
        .message
        .as_deref()
        .unwrap_or("")
        .contains("receipts"));
    assert_eq!(
        report.sample_response.as_ref().and_then(|r| r.label.as_deref()),
        Some("receipts")
    );

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    assert!(logs.iter().any(|l| l.method == "GET" && l.path == "/health"));
    assert!(logs
        .iter()
        .any(|l| l.method == "POST" && l.path == "/v1/systemone"));
}

#[tokio::test]
async fn spam_label_gets_explicit_definition_in_jev_and_openai_prompts() {
    let server = MockServer::start(|req| match req.path.as_str() {
        "/v1/systemone" => MockResponseSpec::json(
            200,
            json!({
                "model": "jev-1.13.0",
                "answers": {
                    "category": {
                        "type": "choice",
                        "choice": "spam",
                        "probabilities": { "spam": 0.97, "newsletters": 0.03 },
                        "confidence": 0.97
                    }
                }
            }),
        ),
        "/v1/chat/completions" => MockResponseSpec::json(
            200,
            json!({
                "model": "qwen2.5",
                "choices": [{
                    "message": {
                        "role": "assistant",
                        "content": "{\"label\": \"spam\", \"confidence\": 0.95}"
                    }
                }]
            }),
        ),
        _ => MockResponseSpec::json(404, json!({})),
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.jev", "tok").unwrap();
    let sink = Arc::new(hearth_classify::InMemoryNetworkLogSink::new());

    let spam_req = DecisionRequest {
        request_id: "req-spam-1".to_string(),
        task: DecisionTaskKind::Choice,
        question: "Which category fits this thread?".to_string(),
        input_text: "Subject: URGENT WIRE TRANSFER CLAIM PRIZE\n\nSend bank info now".to_string(),
        labels: vec![
            "important".to_string(),
            "newsletters".to_string(),
            "spam".to_string(),
        ],
        context: None,
    };

    // 1. Jev /v1/systemone sends rich spam criterion description.
    let jev = JevProvider::new(
        "jev",
        Some(server.base_url()),
        Some("jev-latest".to_string()),
        Some("hearth.jev".to_string()),
        secrets.clone(),
        sink.clone(),
    )
    .unwrap();
    let jev_resp = jev.decide(spam_req.clone()).await.unwrap();
    assert_eq!(jev_resp.label.as_deref(), Some("spam"));

    // 2. OpenAI-compatible chat endpoint includes spam guidance in prompt & system message.
    let compat = JevCompatibleProvider::new(
        "local",
        server.base_url(),
        Some("qwen2.5".to_string()),
        None,
        secrets,
        sink,
    )
    .unwrap()
    .with_decide_path("/v1/chat/completions");
    let compat_resp = compat.decide(spam_req).await.unwrap();
    assert_eq!(compat_resp.label.as_deref(), Some("spam"));

    let reqs = server.requests();
    assert_eq!(reqs.len(), 2);
    let jev_body: Value = serde_json::from_str(&reqs[0].body).unwrap();
    let spam_criterion = jev_body["questions"]["category"]["criteria"]["spam"]
        .as_str()
        .unwrap();
    assert!(spam_criterion.contains("phishing"));
    assert!(spam_criterion.contains("quarantined"));

    let chat_body: Value = serde_json::from_str(&reqs[1].body).unwrap();
    let sys_msg = chat_body["messages"][0]["content"].as_str().unwrap();
    let usr_msg = chat_body["messages"][1]["content"].as_str().unwrap();
    assert!(sys_msg.contains("spam"));
    assert!(usr_msg.contains("Category definitions:"));
    assert!(usr_msg.contains("phishing"));
}

#[tokio::test]
async fn rule_decided_threads_make_zero_http_calls_and_create_zero_network_logs() {
    let server = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "needs-reply", "confidence": 0.99 }))
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let cfg = base_config(
        "local",
        vec![],
        vec![(
            "local",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(server.base_url()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        )],
    );
    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();

    let correction = SenderRuleSpec {
        id: "corr-1".to_string(),
        account_id: Some("acc-1".to_string()),
        sender_key: "custom@vendor.example".to_string(),
        subject_pattern: None,
        category_id: "cat-receipts".to_string(),
        source: "correction".to_string(),
    };

    // In fallback mode, deterministic rules map into the 5 top-level tabs + 4 Updates sub-labels
    // + cross-category `needs_reply` flag with ZERO HTTP calls and ZERO network_log entries.
    let cases: Vec<(RuleInput, &str, Option<&str>, bool, ClassificationSource)> = vec![
        (
            RuleInput {
                from_address: "promo@spammer.invalid".to_string(),
                subject: "Claim prize".to_string(),
                label_ids: vec!["SPAM".to_string()],
                ..RuleInput::default()
            },
            CAT_SPAM,
            None,
            false,
            ClassificationSource::GmailSpam,
        ),
        (
            RuleInput {
                account_id: Some("acc-1".to_string()),
                from_address: "custom@vendor.example".to_string(),
                subject: "Hello there".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_RECEIPTS),
            false,
            ClassificationSource::SenderRule,
        ),
        (
            RuleInput {
                from_address: "no-reply@swappa.com".to_string(),
                subject: "New comment on your Swappa listing #42".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_NOTIFICATIONS),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "dse@docusign.net".to_string(),
                subject: "Please DocuSign: Consulting Agreement".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_NOTIFICATIONS),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "dse@docusign.net".to_string(),
                subject: "Completed: Please DocuSign: Consulting Agreement".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_NOTIFICATIONS),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "no-reply@accounts.google.com".to_string(),
                subject: "Security alert: New sign-in".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_SECURITY),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "USPSInformeddelivery@informeddelivery.usps.com".to_string(),
                subject: "Your Daily Digest — USPS Informed Delivery".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_SHIPPING),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "noreply@robinhood.com".to_string(),
                subject: "Your limit order to buy AAPL was executed".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_NOTIFICATIONS),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "noreply@robinhood.com".to_string(),
                subject: "Your Robinhood Gold Card statement is ready".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_RECEIPTS),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "messages-noreply@linkedin.com".to_string(),
                subject: "Jordan messaged you on LinkedIn".to_string(),
                ..RuleInput::default()
            },
            CAT_SOCIAL,
            None,
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "editors-noreply@linkedin.com".to_string(),
                subject: "LinkedIn News: Daily Rundown".to_string(),
                ..RuleInput::default()
            },
            CAT_PROMOTIONS,
            None,
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "deals@shop.example".to_string(),
                subject: "Flash sale: 40% off everything!".to_string(),
                label_ids: vec!["CATEGORY_PROMOTIONS".to_string()],
                ..RuleInput::default()
            },
            CAT_PROMOTIONS,
            None,
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "alex@colleague.example".to_string(),
                subject: "Accepted: Weekly Sync @ Tue 2pm".to_string(),
                ..RuleInput::default()
            },
            CAT_UPDATES,
            Some(CAT_NOTIFICATIONS),
            false,
            ClassificationSource::Rule,
        ),
        (
            RuleInput {
                from_address: "dev@googlegroups.com".to_string(),
                subject: "[dev-list] Quarterly roadmap thread".to_string(),
                ..RuleInput::default()
            },
            CAT_FORUMS,
            None,
            false,
            ClassificationSource::Rule,
        ),
    ];

    for (input, expected_cat, expected_sub, expected_nr, expected_src) in cases {
        let res = router
            .classify_with_rules(
                &input,
                std::slice::from_ref(&correction),
                RuleEvalOptions::default(),
                vec![],
                None,
            )
            .await
            .unwrap();
        assert_eq!(res.category, expected_cat);
        assert_eq!(res.sub_category.as_deref(), expected_sub);
        assert_eq!(res.needs_reply, expected_nr);
        assert_eq!(res.source, expected_src);
        assert!(!res.called_model);
        assert!(!res.leaves_device);
    }

    assert!(
        server.requests().is_empty(),
        "deterministic rules must never contact the HTTP provider"
    );
    assert!(
        db.list_network_log(50).unwrap().is_empty(),
        "rule-decided threads must create ZERO network_log entries"
    );
}

#[tokio::test]
async fn model_receives_domain_only_bulk_flag_and_valid_fallback_tab_criteria_without_retired_labels() {
    let server = MockServer::start(|_| {
        MockResponseSpec::json(
            200,
            json!({
                "model": "jev-1.13.0",
                "answers": {
                    "category": {
                        "type": "choice",
                        "choice": "primary",
                        "probabilities": { "primary": 0.93, "updates": 0.07 },
                        "confidence": 0.93
                    }
                }
            }),
        )
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.jev", "synthetic-tok").unwrap();
    let db = Database::open_in_memory().unwrap();
    let cfg = base_config(
        "jev",
        vec![],
        vec![(
            "jev",
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: Some(server.base_url()),
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        )],
    );
    let router = ClassifierRouter::from_database(cfg, secrets, db).unwrap();

    let human_input = RuleInput {
        from_address: "Pat Private <pat.private@partner.example>".to_string(),
        subject: "Thursday lunch?".to_string(),
        body_excerpt: "Are you free at noon Thursday?".to_string(),
        has_user_sent_message: true,
        ..RuleInput::default()
    };

    let res = router
        .classify_with_rules(&human_input, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(res.category, CAT_PRIMARY);
    assert_eq!(res.source, ClassificationSource::Model);
    assert!(res.needs_reply);
    assert_eq!(res.needs_reply_source, Some(ClassificationSource::Rule));
    assert!(res.called_model);

    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    let body: Value = serde_json::from_str(&reqs[0].body).unwrap();
    let state_text = body["state"].as_str().unwrap();
    assert!(state_text.contains("Sender-Domain: partner.example"));
    assert!(state_text.contains("Bulk: false"));
    assert!(state_text.contains("User-Replied: true"));
    assert!(!state_text.contains("pat.private"));
    assert!(!state_text.contains("Pat Private"));

    let criteria = body["questions"]["category"]["criteria"].as_object().unwrap();
    for slug in FALLBACK_MODEL_LABELS {
        assert!(criteria.contains_key(slug), "missing criterion for {slug}");
    }
    assert!(
        !criteria.contains_key("newsletters"),
        "retired 'newsletters' must NEVER be sent to the model"
    );
    assert!(
        !criteria.contains_key("important"),
        "retired 'important' must NEVER be sent to the model"
    );
    let needs_reply_desc = label_criterion_description("needs-reply", None);
    assert!(needs_reply_desc.contains("Accepted:"));
    assert!(needs_reply_desc.contains("thank-you"));
}

#[tokio::test]
async fn local_only_and_low_confidence_fall_back_to_primary_not_other() {
    let server = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "primary", "confidence": 0.41 }))
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.jev", "synthetic-tok").unwrap();
    let db = Database::open_in_memory().unwrap();

    // 1. Low confidence falls back to `primary` in fallback mode (not None / Other).
    let cfg = base_config(
        "local",
        vec![],
        vec![(
            "local",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(server.base_url()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        )],
    );
    let router = ClassifierRouter::from_database(cfg, secrets.clone(), db.clone()).unwrap();
    let human = RuleInput {
        from_address: "sam@friend.example".to_string(),
        subject: "Checking in".to_string(),
        body_excerpt: "Hope your week is going well.".to_string(),
        ..RuleInput::default()
    };
    let low_res = router
        .classify_with_rules(&human, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(low_res.category, CAT_PRIMARY);
    assert_eq!(low_res.category_id, "cat-primary");
    assert_eq!(low_res.source, ClassificationSource::Fallback);

    // 2. Local-only mode with cloud profile blocks network and falls back to `primary`.
    let cloud_url = format!("http://api.jev.test:{}", server.addr.port());
    let mut local_only_cfg = base_config(
        "jev",
        vec![],
        vec![(
            "jev",
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: Some(cloud_url),
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        )],
    );
    local_only_cfg.privacy.local_only_mode = true;
    let db2 = Database::open_in_memory().unwrap();
    let router_lo = ClassifierRouter::from_database(local_only_cfg, secrets, db2.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", server.addr))
        .unwrap();
    let lo_res = router_lo
        .classify_with_rules(&human, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(lo_res.category, CAT_PRIMARY);
    assert_eq!(lo_res.source, ClassificationSource::Fallback);
    assert!(!lo_res.called_model);
    assert!(db2.list_network_log(10).unwrap().is_empty());

    // 3. Bulk Guard directly remaps model `needs-reply` for bulk/no-reply.
    let mut sneaky_bulk = RuleInput {
        from_address: "hello@brand.example".to_string(),
        subject: "Quick question for you?".to_string(),
        ..RuleInput::default()
    };
    sneaky_bulk
        .headers
        .insert("List-Unsubscribe".to_string(), "<https://brand.example/u>".to_string());
    let (guarded, remapped) = apply_bulk_guard(&sneaky_bulk, CAT_NEEDS_REPLY);
    assert!(remapped);
    assert_eq!(guarded, CAT_PROMOTIONS);
}

#[test]
fn eval_db_loader_reads_sqlite_readonly_and_prints_zero_content() {
    let unique = uuid::Uuid::new_v4();
    let tmp_dir = std::env::temp_dir().join(format!("hearth-eval-test-{unique}"));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("test.sqlite");
    let labels_path = tmp_dir.join("labels.jsonl");

    let db = Database::open_file(&db_path).unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-1', 'gmail', 'owner@synthetic.invalid', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')",
            [],
        )?;
        conn.execute(
            "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, last_message_at, message_count, created_at, updated_at)
             VALUES
                ('t-1', 'acc-1', 'pt-1', 'Secret Synthetic Subject 99', 'Secret body snippet', '2026-12-15T00:00:00Z', 1, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z'),
                ('t-2', 'acc-1', 'pt-2', 'New comment on your Swappa listing #42', 'Buyer asked a question', '2026-12-15T00:01:00Z', 1, '2026-12-15T00:01:00Z', '2026-12-15T00:01:00Z'),
                ('t-3', 'acc-1', 'pt-3', 'Please sign: Consulting Agreement', 'Signature requested', '2026-12-15T00:02:00Z', 1, '2026-12-15T00:02:00Z', '2026-12-15T00:02:00Z'),
                ('t-4', 'acc-1', 'pt-4', 'Completed: Please sign: Consulting Agreement', 'All parties signed', '2026-12-15T00:03:00Z', 1, '2026-12-15T00:03:00Z', '2026-12-15T00:03:00Z')",
            [],
        )?;
        conn.execute(
            "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, snippet, body_text, sent_at, headers_json, created_at)
             VALUES
                ('m-1', 't-1', 'acc-1', 'pm-1', '{\"email\":\"billing@shop.example\"}', 'Your receipt #99', 'Thanks for buying', 'Receipt total $20', '2026-12-15T00:00:00Z', '{\"Precedence\":\"bulk\"}', '2026-12-15T00:00:00Z'),
                ('m-2', 't-2', 'acc-1', 'pm-2', '{\"email\":\"no-reply@swappa.com\"}', 'New comment on your Swappa listing #42', 'Buyer asked a question', 'Is the charger included?', '2026-12-15T00:01:00Z', '{\"Precedence\":\"bulk\"}', '2026-12-15T00:01:00Z'),
                ('m-3', 't-3', 'acc-1', 'pm-3', '{\"email\":\"dse@docusign.net\"}', 'Please sign: Consulting Agreement', 'Signature requested', 'Review and sign attached.', '2026-12-15T00:02:00Z', '{\"Precedence\":\"bulk\"}', '2026-12-15T00:02:00Z'),
                ('m-4', 't-4', 'acc-1', 'pm-4', '{\"email\":\"dse@docusign.net\"}', 'Completed: Please sign: Consulting Agreement', 'All parties signed', 'Download your signed copy.', '2026-12-15T00:03:00Z', '{\"Precedence\":\"bulk\"}', '2026-12-15T00:03:00Z')",
            [],
        )?;
        conn.execute(
            "INSERT INTO sender_rules (id, account_id, sender_key, subject_pattern, category_id, source, hit_count, created_at)
             VALUES ('corr-1', 'acc-1', 'custom-alerts@partner.example', NULL, 'cat-receipts', 'correction', 1, 1765756800)",
            [],
        )?;
        Ok(())
    })
    .unwrap();

    std::fs::write(
        &labels_path,
        concat!(
            "{\"thread_id\":\"t-1\",\"category\":\"receipts\"}\n",
            "{\"thread_id\":\"t-2\",\"category\":\"notifications\"}\n",
            "{\"thread_id\":\"t-3\",\"category\":\"notifications\"}\n",
            "{\"thread_id\":\"t-4\",\"category\":\"notifications\"}\n",
        ),
    )
    .unwrap();

    let (cases, rules) = hearth_classify::eval::load_eval_cases_from_db(&db_path, &labels_path).unwrap();
    assert_eq!(cases.len(), 4);
    assert!(
        rules
            .iter()
            .any(|r| r.source == "correction" && r.sender_key == "custom-alerts@partner.example"),
        "expected learned correction row loaded from sender_rules"
    );

    let report = hearth_classify::eval::evaluate_simple_labels_pipeline(
        &cases,
        &rules,
        RuleEvalOptions::default(),
        ClassificationMode::LocalFallback,
    );
    assert_eq!(report.total, 4);
    assert_eq!(report.updates_sub_correct, 4);
    assert_eq!(report.needs_reply_predicted, 0);
    assert_eq!(report.needs_reply_bulk, 0);

    let output = hearth_classify::eval::format_eval_output(&report, None, None, None);
    assert!(!output.contains("Secret Synthetic Subject"));
    assert!(!output.contains("billing@shop.example"));
    assert!(!output.contains("no-reply@swappa.com"));
    assert!(!output.contains("dse@docusign.net"));
    assert!(!output.contains("Receipt total"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn cloud_classifier_without_api_key_makes_zero_http_requests_and_zero_network_logs() {
    let cloud_server = MockServer::start(|_| {
        MockResponseSpec::json(
            200,
            json!({
                "model": "jev-1.13.0",
                "answers": {
                    "category": {
                        "type": "choice",
                        "choice": "primary",
                        "probabilities": { "primary": 0.94, "updates": 0.06 },
                        "confidence": 0.94
                    }
                }
            }),
        )
    })
    .await;

    let cloud_jev_url = format!("http://api.jev.test:{}", cloud_server.addr.port());
    let cloud_compat_url = format!("http://api.cloud-openai.test:{}", cloud_server.addr.port());

    let human_input = RuleInput {
        from_address: "Casey Private <casey.private@client.example>".to_string(),
        subject: "Can we meet Tuesday?".to_string(),
        body_excerpt: format!("Confidential question: {}", "x".repeat(1_500)),
        has_user_sent_message: false,
        ..RuleInput::default()
    };

    // 1. Active `jev` cloud profile with NO key entered in SecretStore -> 0 HTTP requests, 0 network logs.
    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let jev_cfg = base_config(
        "jev",
        vec![],
        vec![(
            "jev",
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: Some(cloud_jev_url.clone()),
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        )],
    );
    let router_no_key = ClassifierRouter::from_database(jev_cfg.clone(), secrets.clone(), db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap();

    let err = router_no_key
        .classify(sample_request("req-no-key-jev"))
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        ClassifyError::CloudApiKeyRequired { ref profile_id, ref host }
            if profile_id == "jev" && host == "api.jev.test"
    ));
    let rule_res = router_no_key
        .classify_with_rules(&human_input, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(rule_res.category, CAT_PRIMARY);
    assert!(rule_res.needs_reply);
    assert_eq!(rule_res.source, ClassificationSource::Fallback);
    assert!(!rule_res.called_model);
    assert!(!rule_res.leaves_device);
    let tc = router_no_key.test_connection_detailed("jev").await.unwrap();
    assert_eq!(tc.health.status, HealthStatus::Unavailable);
    assert!(tc.sample_response.is_none());

    // 1b. Gmail categories-on mode with undecided Updates thread & NO API key -> falls back to
    //     `updates` / `notifications` with ZERO HTTP requests (AC 16).
    let undecided_update = RuleInput {
        from_address: "noreply@unknown-vendor.example".to_string(),
        subject: "Monthly summary".to_string(),
        body_excerpt: "Your receipt total is $29.00.".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let gmail_no_key_res = router_no_key
        .classify_thread(
            &undecided_update,
            &[],
            ClassifyThreadOptions {
                mode: ClassificationMode::GmailCategories,
                latest_message_label_ids: None,
                resolved_gmail_category: None,
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(gmail_no_key_res.category, CAT_UPDATES);
    assert_eq!(gmail_no_key_res.sub_category.as_deref(), Some(CAT_NOTIFICATIONS));
    assert_eq!(gmail_no_key_res.sub_source, Some(ClassificationSource::Fallback));
    assert!(!gmail_no_key_res.called_model);
    assert!(!gmail_no_key_res.leaves_device);

    // 2. Whitespace-only API key also makes 0 HTTP requests and 0 network logs.
    secrets.set_secret("hearth.jev", "   \t\n  ").unwrap();
    let err_blank = router_no_key
        .classify(sample_request("req-blank-key-jev"))
        .await
        .unwrap_err();
    assert!(matches!(err_blank, ClassifyError::CloudApiKeyRequired { .. }));
    let rule_res_blank = router_no_key
        .classify_with_rules(&human_input, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(rule_res_blank.category, CAT_PRIMARY);
    assert!(!rule_res_blank.called_model);

    // 3. Cloud `jev_compatible` with `keychain_item: None` AND with missing secret -> 0 HTTP requests.
    let compat_cfg_none = base_config(
        "cloud_compat",
        vec![],
        vec![(
            "cloud_compat",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(cloud_compat_url.clone()),
                model: Some("gpt-4o-mini".to_string()),
                keychain_item: None,
            },
        )],
    );
    let router_compat_none =
        ClassifierRouter::from_database(compat_cfg_none, secrets.clone(), db.clone())
            .unwrap()
            .with_http_builder(client_with_cloud_alias(
                "api.cloud-openai.test",
                cloud_server.addr,
            ))
            .unwrap();
    assert!(matches!(
        router_compat_none
            .classify(sample_request("req-compat-no-item"))
            .await,
        Err(ClassifyError::CloudApiKeyRequired { .. })
    ));
    let direct_compat = JevCompatibleProvider::with_http_builder(
        "cloud_compat_direct",
        cloud_compat_url,
        Some("gpt-4o-mini".to_string()),
        None,
        secrets.clone(),
        Arc::new(hearth_classify::InMemoryNetworkLogSink::new()),
        client_with_cloud_alias("api.cloud-openai.test", cloud_server.addr),
    )
    .unwrap();
    assert!(matches!(
        direct_compat
            .decide(sample_request("req-direct-no-key"))
            .await,
        Err(HearthError::SecretStore(_))
    ));
    assert_eq!(
        direct_compat.health().await.unwrap().status,
        HealthStatus::Unavailable
    );

    assert!(
        cloud_server.requests().is_empty(),
        "ZERO HTTP requests may hit a cloud host when no API key is entered"
    );
    assert!(
        db.list_network_log(50).unwrap().is_empty(),
        "ZERO cloud network_log entries may be created when no API key is entered"
    );

    // 4. Once user enters their own API key, mail goes straight to the configured provider
    //    with Subject, Sender-Domain (no full address), Bulk flag, and <= 1,200 body chars.
    secrets.set_secret("hearth.jev", "user-own-jev-key").unwrap();
    let authed_res = router_no_key
        .classify_with_rules(&human_input, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(authed_res.category, CAT_PRIMARY);
    assert!(authed_res.needs_reply);
    assert_eq!(authed_res.source, ClassificationSource::Model);
    assert!(authed_res.called_model);
    assert!(authed_res.leaves_device);

    let reqs = cloud_server.requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(
        reqs[0].authorization.as_deref(),
        Some("Bearer user-own-jev-key")
    );
    let sent: Value = serde_json::from_str(&reqs[0].body).unwrap();
    let state_text = sent["state"].as_str().unwrap();
    assert!(state_text.contains("Subject: Can we meet Tuesday?"));
    assert!(state_text.contains("Sender-Domain: client.example"));
    assert!(state_text.contains("Bulk: false"));
    assert!(!state_text.contains("casey.private"));
    let body_part = state_text.split("\n\n").nth(1).unwrap();
    assert_eq!(body_part.chars().count(), 1_200);
}

#[tokio::test]
async fn cloud_fallback_without_api_key_is_skipped_with_zero_cloud_requests() {
    let failing_local =
        MockServer::start(|_| MockResponseSpec::json(500, json!({ "error": "local down" }))).await;
    let healthy_local = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "primary", "confidence": 0.91 }))
    })
    .await;
    let cloud_server = MockServer::start(|_| {
        MockResponseSpec::json(200, json!({ "label": "primary", "confidence": 0.99 }))
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let cloud_url = format!("http://api.jev.test:{}", cloud_server.addr.port());

    // 1. Failing local primary -> keyless cloud fallback (even with AllowCloudFallbackApprover):
    //    cloud must receive 0 HTTP requests and 0 cloud network_log entries.
    let cfg = base_config(
        "local",
        vec!["jev"],
        vec![
            (
                "local",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(failing_local.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
            (
                "jev",
                ClassifierProfile {
                    kind: ClassifierProfileKind::Jev,
                    base_url: Some(cloud_url.clone()),
                    model: Some("jev-latest".to_string()),
                    keychain_item: Some("hearth.jev".to_string()),
                },
            ),
        ],
    );
    let router = ClassifierRouter::from_database(cfg, secrets.clone(), db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap()
        .with_cloud_fallback_approver(Arc::new(hearth_classify::AllowCloudFallbackApprover));

    let human = RuleInput {
        from_address: "alex@friend.example".to_string(),
        subject: "Dinner tonight?".to_string(),
        body_excerpt: "Want to grab ramen at 7?".to_string(),
        ..RuleInput::default()
    };
    let res = router
        .classify_with_rules(&human, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(res.category, CAT_PRIMARY);
    assert!(res.needs_reply);
    assert_eq!(res.source, ClassificationSource::Fallback);
    assert!(cloud_server.requests().is_empty());
    let logs = db.list_network_log(20).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].provider_id, "local");

    // 2. Keyless cloud active -> healthy local fallback: skips cloud (0 cloud HTTP calls) and runs local.
    let cfg_reverse = base_config(
        "jev",
        vec!["local"],
        vec![
            (
                "jev",
                ClassifierProfile {
                    kind: ClassifierProfileKind::Jev,
                    base_url: Some(cloud_url),
                    model: Some("jev-latest".to_string()),
                    keychain_item: Some("hearth.jev".to_string()),
                },
            ),
            (
                "local",
                ClassifierProfile {
                    kind: ClassifierProfileKind::JevCompatible,
                    base_url: Some(healthy_local.base_url()),
                    model: Some("clef-flash".to_string()),
                    keychain_item: None,
                },
            ),
        ],
    );
    let router2 = ClassifierRouter::from_database(cfg_reverse, secrets, db.clone())
        .unwrap()
        .with_http_builder(client_with_cloud_alias("api.jev.test", cloud_server.addr))
        .unwrap();
    let res2 = router2
        .classify_with_rules(&human, &[], RuleEvalOptions::default(), vec![], None)
        .await
        .unwrap();
    assert_eq!(res2.category, CAT_PRIMARY);
    assert!(res2.needs_reply);
    assert_eq!(res2.provider_id, "local");
    assert!(!res2.leaves_device);
    assert!(cloud_server.requests().is_empty());
    assert!(db.list_network_log(20).unwrap().iter().all(|l| l.provider_id == "local"));
}

#[tokio::test]
async fn gmail_categories_on_makes_zero_model_calls_outside_updates_and_restricts_updates_model_to_4_sub_labels() {
    let server = MockServer::start(|_| {
        MockResponseSpec::json(
            200,
            json!({
                "model": "jev-1.13.0",
                "answers": {
                    "category": {
                        "type": "choice",
                        "choice": "receipts",
                        "probabilities": {
                            "receipts": 0.91,
                            "shipping": 0.03,
                            "security": 0.02,
                            "notifications": 0.04
                        },
                        "confidence": 0.91
                    }
                }
            }),
        )
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.jev", "synthetic-tok").unwrap();
    let db = Database::open_in_memory().unwrap();
    let cfg = base_config(
        "jev",
        vec![],
        vec![(
            "jev",
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: Some(server.base_url()),
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        )],
    );
    let router = ClassifierRouter::from_database(cfg, secrets, db.clone()).unwrap();

    struct NonUpdatesCase {
        input: RuleInput,
        latest_labels: Option<Vec<String>>,
        expected_tab: &'static str,
        expected_src: ClassificationSource,
        expected_nr: bool,
    }

    // AC 4: Primary, Social, Promotions, Forums, and missing-CATEGORY fallback MUST trigger
    // ZERO classifier model calls and ZERO network_log entries!
    let non_updates_cases = vec![
        NonUpdatesCase {
            input: RuleInput {
                from_address: "alex@studio.example".to_string(),
                subject: "Thursday design review time?".to_string(),
                body_excerpt: "Can we meet at 3pm?".to_string(),
                label_ids: vec!["INBOX".to_string(), "CATEGORY_PERSONAL".to_string()],
                ..RuleInput::default()
            },
            latest_labels: None,
            expected_tab: CAT_PRIMARY,
            expected_src: ClassificationSource::GmailCategory,
            expected_nr: true,
        },
        // Multi-message thread: older message was CATEGORY_UPDATES, latest message is CATEGORY_PERSONAL -> latest wins!
        NonUpdatesCase {
            input: RuleInput {
                from_address: "maya@partner.example".to_string(),
                subject: "Re: Order follow-up".to_string(),
                body_excerpt: "Could you confirm the shipping date?".to_string(),
                label_ids: vec!["CATEGORY_UPDATES".to_string(), "CATEGORY_PERSONAL".to_string()],
                ..RuleInput::default()
            },
            latest_labels: Some(vec!["INBOX".to_string(), "CATEGORY_PERSONAL".to_string()]),
            expected_tab: CAT_PRIMARY,
            expected_src: ClassificationSource::GmailCategory,
            expected_nr: true,
        },
        NonUpdatesCase {
            input: RuleInput {
                from_address: "messages-noreply@linkedin.com".to_string(),
                subject: "Jordan messaged you on LinkedIn".to_string(),
                label_ids: vec!["CATEGORY_SOCIAL".to_string()],
                ..RuleInput::default()
            },
            latest_labels: None,
            expected_tab: CAT_SOCIAL,
            expected_src: ClassificationSource::GmailCategory,
            expected_nr: false,
        },
        NonUpdatesCase {
            input: RuleInput {
                from_address: "hello@saas-vendor.example".to_string(),
                subject: "Quick question for you?".to_string(),
                headers: [("List-Unsubscribe".to_string(), "<https://saas-vendor.example/u>".to_string())]
                    .into_iter()
                    .collect(),
                label_ids: vec!["CATEGORY_PROMOTIONS".to_string()],
                ..RuleInput::default()
            },
            latest_labels: None,
            expected_tab: CAT_PROMOTIONS,
            expected_src: ClassificationSource::GmailCategory,
            expected_nr: false,
        },
        NonUpdatesCase {
            input: RuleInput {
                from_address: "rust-users@googlegroups.com".to_string(),
                subject: "[rust-users] Async discussion".to_string(),
                headers: [
                    ("List-Id".to_string(), "<rust-users.googlegroups.com>".to_string()),
                    ("Precedence".to_string(), "list".to_string()),
                ]
                .into_iter()
                .collect(),
                label_ids: vec!["CATEGORY_FORUMS".to_string()],
                ..RuleInput::default()
            },
            latest_labels: None,
            expected_tab: CAT_FORUMS,
            expected_src: ClassificationSource::GmailCategory,
            expected_nr: false,
        },
        // No CATEGORY_* label -> falls back to `primary` with source `fallback`, ZERO model calls!
        NonUpdatesCase {
            input: RuleInput {
                from_address: "sam@friend.example".to_string(),
                subject: "Quick hello".to_string(),
                body_excerpt: "Hope your week is going well.".to_string(),
                label_ids: vec!["INBOX".to_string()],
                ..RuleInput::default()
            },
            latest_labels: None,
            expected_tab: CAT_PRIMARY,
            expected_src: ClassificationSource::Fallback,
            expected_nr: false,
        },
    ];

    for case in non_updates_cases {
        let res = router
            .classify_thread(
                &case.input,
                &[],
                ClassifyThreadOptions {
                    mode: ClassificationMode::GmailCategories,
                    latest_message_label_ids: case.latest_labels,
                    resolved_gmail_category: None,
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(res.category, case.expected_tab);
        assert_eq!(res.source, case.expected_src);
        assert_eq!(res.sub_category, None);
        assert_eq!(res.needs_reply, case.expected_nr);
        assert!(!res.called_model);
        assert!(!res.leaves_device);
    }

    assert!(
        server.requests().is_empty(),
        "AC 4 violated: model was called for non-Updates Gmail threads!"
    );
    assert!(
        db.list_network_log(50).unwrap().is_empty(),
        "AC 4 violated: network_log had entries for non-Updates Gmail threads!"
    );

    // Bulk Swappa buyer comment in Gmail CATEGORY_UPDATES keeps `updates`/`notifications`
    // AND sets `needs_reply = false` (blocked by bulk guard) with ZERO model calls.
    let swappa_update = RuleInput {
        from_address: "no-reply@swappa.com".to_string(),
        subject: "New comment on your Swappa listing #SW-123".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let swappa_res = router
        .classify_thread(
            &swappa_update,
            &[],
            ClassifyThreadOptions {
                mode: ClassificationMode::GmailCategories,
                latest_message_label_ids: None,
                resolved_gmail_category: None,
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(swappa_res.category, CAT_UPDATES);
    assert_eq!(swappa_res.source, ClassificationSource::GmailCategory);
    assert_eq!(swappa_res.sub_category.as_deref(), Some(CAT_NOTIFICATIONS));
    assert!(!swappa_res.needs_reply);
    assert_eq!(swappa_res.needs_reply_source, None);
    assert_eq!(swappa_res.needs_reply_reason, "bulk_guard:excluded");
    assert!(!swappa_res.called_model);
    assert!(server.requests().is_empty());

    // AC 3: Ambiguous thread INSIDE `CATEGORY_UPDATES` invokes model with STRICTLY the 4 Updates sub-labels!
    let ambiguous_update = RuleInput {
        from_address: "noreply@artisan-studio.example".to_string(),
        subject: "Monthly summary from Artisan Studio".to_string(),
        body_excerpt: "Total paid: $75.00 for your custom print.".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let upd_res = router
        .classify_thread(
            &ambiguous_update,
            &[],
            ClassifyThreadOptions {
                mode: ClassificationMode::GmailCategories,
                latest_message_label_ids: None,
                resolved_gmail_category: None,
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(upd_res.category, CAT_UPDATES);
    assert_eq!(upd_res.source, ClassificationSource::GmailCategory);
    assert_eq!(upd_res.sub_category.as_deref(), Some(CAT_RECEIPTS));
    assert_eq!(upd_res.sub_source, Some(ClassificationSource::Model));
    assert!(!upd_res.needs_reply);
    assert!(upd_res.called_model);

    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    let sent: Value = serde_json::from_str(&reqs[0].body).unwrap();
    let criteria = sent["questions"]["category"]["criteria"].as_object().unwrap();
    let mut keys: Vec<&str> = criteria.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let mut expected_keys = UPDATES_SUB_LABELS.to_vec();
    expected_keys.sort_unstable();
    assert_eq!(
        keys, expected_keys,
        "Updates model call MUST choose ONLY among the 4 Updates sub-labels"
    );
}

#[tokio::test]
async fn updates_sub_label_precedence_and_out_of_set_model_guard_in_gmail_mode() {
    let server = MockServer::start(|_| {
        // Simulate a misbehaving model proposing retired `newsletters` for an Updates thread.
        MockResponseSpec::json(
            200,
            json!({
                "label": "newsletters",
                "confidence": 0.99
            }),
        )
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let db = Database::open_in_memory().unwrap();
    let cfg = base_config(
        "local",
        vec![],
        vec![(
            "local",
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(server.base_url()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        )],
    );
    let router = ClassifierRouter::from_database(cfg, secrets, db).unwrap();

    let gmail_opts = || ClassifyThreadOptions {
        mode: ClassificationMode::GmailCategories,
        latest_message_label_ids: None,
        resolved_gmail_category: None,
        ..Default::default()
    };

    // 1. User correction for an Updates sub-label beats Security/Shipping/Receipts rules.
    let sub_rule = SenderRuleSpec {
        id: "rule-sub-1".to_string(),
        account_id: Some("acc-1".to_string()),
        sender_key: "alerts@bank.example".to_string(),
        subject_pattern: None,
        category_id: "cat-receipts".to_string(),
        source: "correction".to_string(),
    };
    let sec_override_input = RuleInput {
        account_id: Some("acc-1".to_string()),
        from_address: "alerts@bank.example".to_string(),
        subject: "Security alert: New sign-in".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let res_corr = router
        .classify_thread(&sec_override_input, &[sub_rule], gmail_opts(), None)
        .await
        .unwrap();
    assert_eq!(res_corr.category, CAT_UPDATES);
    assert_eq!(res_corr.sub_category.as_deref(), Some(CAT_RECEIPTS));
    assert_eq!(res_corr.sub_source, Some(ClassificationSource::SenderRule));
    assert_eq!(res_corr.sub_matched_rule_id.as_deref(), Some("rule-sub-1"));
    assert!(!res_corr.called_model);

    // 2. Security beats Shipping & Receipts inside Updates.
    let sec_vs_rcpt = RuleInput {
        from_address: "no-reply@cardbank.example".to_string(),
        subject: "Fraud Alert: Confirm this transaction receipt of $489.00".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let res_sec = router
        .classify_thread(&sec_vs_rcpt, &[], gmail_opts(), None)
        .await
        .unwrap();
    assert_eq!(res_sec.sub_category.as_deref(), Some(CAT_SECURITY));
    assert!(!res_sec.called_model);

    // 3. Shipping beats Receipts inside Updates (e.g. "Shipped" from billing/receipts sender).
    let ship_input = RuleInput {
        from_address: "Receipts@united.com".to_string(),
        subject: "Flight confirmation: SFO to ORD".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let res_ship = router
        .classify_thread(&ship_input, &[], gmail_opts(), None)
        .await
        .unwrap();
    assert_eq!(res_ship.sub_category.as_deref(), Some(CAT_SHIPPING));
    assert!(!res_ship.called_model);

    // 4. Undecided Updates thread where model returns an invalid/retired label (`newsletters`)
    //    is coerced safely to `notifications` with `Fallback` source.
    let ambiguous = RuleInput {
        from_address: "noreply@unknown-svc.example".to_string(),
        subject: "Account notice".to_string(),
        body_excerpt: "General update on your profile.".to_string(),
        label_ids: vec!["CATEGORY_UPDATES".to_string()],
        ..RuleInput::default()
    };
    let res_guard = router
        .classify_thread(&ambiguous, &[], gmail_opts(), None)
        .await
        .unwrap();
    assert_eq!(res_guard.category, CAT_UPDATES);
    assert_eq!(res_guard.sub_category.as_deref(), Some(CAT_NOTIFICATIONS));
    assert_eq!(res_guard.sub_source, Some(ClassificationSource::Fallback));
    assert!(res_guard.called_model);
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test]
async fn gemini_decision_2_shared_rubric_inverted_batch_classifies_multiple_emails_in_one_request() {
    use hearth_classify::{
        BatchClassifyItem, CorrectionExample, InMemoryNetworkLogSink, SmartRuleSpec,
    };

    let server = MockServer::start(|req| {
        if req.method == "POST" && req.path == "/v1beta/decisions" {
            let body: Value = serde_json::from_str(&req.body).expect("json body");
            assert_eq!(body["model"], "gemini-decision-2");
            let input_str = body["input"].as_str().expect("string input");
            // Shared rubric + user corrections appear ONCE in the shared input
            assert!(input_str.contains("INBOX TAB DEFINITIONS:"));
            assert!(input_str.contains("USER PREFERENCES (RECENT MANUAL CORRECTIONS"));
            assert!(input_str.contains("[EMAIL #1]"));
            assert!(input_str.contains("[EMAIL #2]"));
            assert!(input_str.contains("[EMAIL #3]"));
            let q = body["questions"].as_object().expect("questions object");
            assert!(q.contains_key("e1_tab"));
            assert!(q.contains_key("e1_urg"));
            assert_eq!(q["e1_urg"]["type"], "score");
            assert!(q.contains_key("e1_sr_0"));

            return MockResponseSpec::json(
                200,
                json!({
                    "model": "gemini-decision-2",
                    "answers": {
                        "e1_tab": { "type": "choice", "choice": "primary", "confidence": 0.97, "probabilities": { "primary": 0.97 } },
                        "e1_sub": { "type": "choice", "choice": "notifications", "confidence": 0.85 },
                        "e1_nr": { "type": "noul", "noul": 0.96, "confidence": 0.96 },
                        "e1_urg": { "type": "score", "score": 3.4, "confidence": 0.89 },
                        "e1_phish": { "type": "noul", "noul": 0.02, "confidence": 0.98 },
                        "e1_ddl": { "type": "noul", "noul": 0.94, "confidence": 0.94 },
                        "e1_sr_0": { "type": "noul", "noul": 0.95, "confidence": 0.95 },

                        "e2_tab": { "type": "choice", "choice": "updates", "confidence": 0.95, "probabilities": { "updates": 0.95 } },
                        "e2_sub": { "type": "choice", "choice": "receipts", "confidence": 0.93 },
                        "e2_urg": { "type": "score", "score": 1.1, "confidence": 0.91 },
                        "e2_phish": { "type": "noul", "noul": 0.01, "confidence": 0.99 },
                        "e2_ddl": { "type": "noul", "noul": 0.05, "confidence": 0.95 },
                        "e2_sr_0": { "type": "noul", "noul": 0.04, "confidence": 0.96 },

                        "e3_tab": { "type": "choice", "choice": "spam", "confidence": 0.98, "probabilities": { "spam": 0.98 } },
                        "e3_sub": { "type": "choice", "choice": "security", "confidence": 0.50 },
                        "e3_nr": { "type": "noul", "noul": 0.99, "confidence": 0.99 },
                        "e3_urg": { "type": "score", "score": 0.2, "confidence": 0.95 },
                        "e3_phish": { "type": "noul", "noul": 0.97, "confidence": 0.97 },
                        "e3_ddl": { "type": "noul", "noul": 0.10, "confidence": 0.90 },
                        "e3_sr_0": { "type": "noul", "noul": 0.99, "confidence": 0.99 }
                    },
                    "usage": { "total_input_tokens": 940, "total_output_tokens": 0 }
                }),
            );
        }
        MockResponseSpec::json(404, json!({"error": "unexpected"}))
    })
    .await;

    let mut cfg = AppConfig::default();
    cfg.privacy.local_only_mode = false;
    cfg.classifier.active = "gemini".to_string();
    cfg.classifier.fallback = vec![];
    cfg.classifier.profiles.insert(
        "gemini".to_string(),
        ClassifierProfile {
            kind: ClassifierProfileKind::GeminiDecision,
            base_url: Some(server.base_url()),
            model: Some("gemini-decision-2".to_string()),
            keychain_item: Some("hearth.gemini".to_string()),
        },
    );

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret("hearth.gemini", "synthetic-gemini-batch-key")
        .unwrap();
    let log = Arc::new(InMemoryNetworkLogSink::new());
    let router = ClassifierRouter::new(cfg, secrets, log.clone()).unwrap();

    let items = vec![
        BatchClassifyItem {
            thread_id: "t-1".to_string(),
            input: RuleInput {
                from_address: "avery@legal.example".to_string(),
                subject: "Mutual NDA redlines".to_string(),
                body_excerpt: "Need sign-off by Friday 5pm for launch.".to_string(),
                ..RuleInput::default()
            },
            options: ClassifyThreadOptions {
                mode: ClassificationMode::LocalFallback,
                enrich_signals: true,
                ..Default::default()
            },
        },
        BatchClassifyItem {
            thread_id: "t-2".to_string(),
            input: RuleInput {
                from_address: "accounts@vendor.example".to_string(),
                subject: "Monthly summary".to_string(),
                body_excerpt: "Your account summary for December is ready.".to_string(),
                label_ids: vec!["CATEGORY_UPDATES".to_string()],
                ..RuleInput::default()
            },
            options: ClassifyThreadOptions {
                mode: ClassificationMode::GmailCategories,
                enrich_signals: true,
                ..Default::default()
            },
        },
        BatchClassifyItem {
            thread_id: "t-3".to_string(),
            input: RuleInput {
                from_address: "ceo-desk@exec-spoof.invalid".to_string(),
                subject: "Quick favor — are you at your desk?".to_string(),
                body_excerpt: "I am in a board meeting. Urgently purchase five $500 gift cards and email me the codes ASAP.".to_string(),
                ..RuleInput::default()
            },
            options: ClassifyThreadOptions {
                mode: ClassificationMode::LocalFallback,
                enrich_signals: true,
                ..Default::default()
            },
        },
    ];

    let smart_rules = vec![SmartRuleSpec {
        id: "sr-legal".to_string(),
        name: "Legal & NDAs".to_string(),
        description: "Contracts, NDAs, and legal review".to_string(),
        min_confidence: 0.75,
    }];
    let corrections = vec![CorrectionExample {
        sender_key: "cold-recruiter.example".to_string(),
        subject_pattern: None,
        target_category: "cat-promotions".to_string(),
    }];

    let results = router
        .classify_threads_batch(&items, &[], &smart_rules, &corrections, None)
        .await;

    // All 3 emails classified in ONE single HTTP call!
    assert_eq!(server.requests().len(), 1);
    assert_eq!(results.len(), 3);

    // 1. Primary NDA email gets urgency, deadline, smart rule, and model needs_reply
    let r1 = results[0].as_ref().unwrap();
    assert_eq!(r1.category, CAT_PRIMARY);
    assert!(r1.needs_reply);
    let sig1 = r1.decision_signals.as_ref().expect("signals on t-1");
    assert!((sig1.urgency_score.unwrap() - 3.4).abs() < 1e-6);
    assert!(sig1.has_deadline);
    assert_eq!(sig1.smart_rule_ids, vec!["sr-legal".to_string()]);

    // 2. Updates email resolved BOTH tab AND `receipts` sub-label in that same single call!
    let r2 = results[1].as_ref().unwrap();
    assert_eq!(r2.category, CAT_UPDATES);
    assert_eq!(r2.sub_category.as_deref(), Some(CAT_RECEIPTS));
    assert!(!r2.needs_reply);

    // 3. Spam email excludes needs_reply & smart rules, keeps phishing_risk!
    let r3 = results[2].as_ref().unwrap();
    assert_eq!(r3.category, CAT_SPAM);
    assert!(!r3.needs_reply);
    let sig3 = r3.decision_signals.as_ref().expect("signals on t-3");
    assert!(sig3.phishing_risk.unwrap() >= 0.95);
    assert!(sig3.smart_rule_ids.is_empty());

    // Network log recorded the single /v1beta/decisions call
    let logs = log.entries().unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].path, "/v1beta/decisions");
}

#[tokio::test]
async fn gemini_decision_2_multimodal_attachments_and_semantic_search_rerank() {
    use hearth_classify::{InMemoryNetworkLogSink, SearchCandidateInput};
    use hearth_core::DecisionAttachment;

    let server = MockServer::start(|req| {
        if req.method == "POST" && req.path == "/v1beta/decisions" {
            let body: Value = serde_json::from_str(&req.body).expect("json body");
            if body["input"].is_array() {
                // Multimodal attachment check: text + image + PDF document
                let parts = body["input"].as_array().unwrap();
                assert_eq!(parts.len(), 3);
                assert_eq!(parts[0]["type"], "text");
                assert_eq!(parts[1]["type"], "image");
                assert_eq!(parts[1]["mime_type"], "image/png");
                assert_eq!(parts[2]["type"], "document");
                assert_eq!(parts[2]["mime_type"], "application/pdf");
                return MockResponseSpec::json(
                    200,
                    json!({
                        "model": "gemini-decision-2",
                        "answers": {
                            "tab": { "type": "choice", "choice": "updates", "confidence": 0.96 },
                            "sub": { "type": "choice", "choice": "receipts", "confidence": 0.94 },
                            "urg": { "type": "score", "score": 1.2, "confidence": 0.90 },
                            "phish": { "type": "noul", "noul": 0.01, "confidence": 0.99 },
                            "ddl": { "type": "noul", "noul": 0.02, "confidence": 0.98 }
                        },
                        "usage": { "total_input_tokens": 512, "total_output_tokens": 0 }
                    }),
                );
            }
            // Semantic search rerank call
            let input_str = body["input"].as_str().unwrap();
            assert!(input_str.contains("USER SEARCH QUERY: chicago hotel receipt"));
            assert!(input_str.contains("[CANDIDATE #1]"));
            assert!(input_str.contains("[CANDIDATE #2]"));
            assert!(input_str.contains("[CANDIDATE #3]"));
            return MockResponseSpec::json(
                200,
                json!({
                    "model": "gemini-decision-2",
                    "answers": {
                        "c1": { "type": "score", "score": 0.2, "confidence": 0.95 },
                        "c2": { "type": "score", "score": 2.95, "confidence": 0.93 },
                        "c3": { "type": "score", "score": 1.6, "confidence": 0.80 }
                    },
                    "usage": { "total_input_tokens": 410, "total_output_tokens": 0 }
                }),
            );
        }
        MockResponseSpec::json(404, json!({"error": "unexpected"}))
    })
    .await;

    let mut cfg = AppConfig::default();
    cfg.privacy.local_only_mode = false;
    cfg.classifier.active = "gemini".to_string();
    cfg.classifier.fallback = vec![];
    cfg.classifier.profiles.insert(
        "gemini".to_string(),
        ClassifierProfile {
            kind: ClassifierProfileKind::GeminiDecision,
            base_url: Some(server.base_url()),
            model: Some("gemini-decision-2".to_string()),
            keychain_item: Some("hearth.gemini".to_string()),
        },
    );

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets.set_secret("hearth.gemini", "synthetic-key").unwrap();
    let log = Arc::new(InMemoryNetworkLogSink::new());
    let router = ClassifierRouter::new(cfg, secrets, log).unwrap();

    // 1. Multimodal single-pass classification with inline PNG + PDF invoice attachment
    let mm_input = RuleInput {
        from_address: "docs@vendor.example".to_string(),
        subject: "Attached".to_string(),
        body_excerpt: "Please see attached files.".to_string(),
        ..RuleInput::default()
    };
    let mm_res = router
        .classify_thread(
            &mm_input,
            &[],
            ClassifyThreadOptions {
                mode: ClassificationMode::LocalFallback,
                attachments: vec![
                    DecisionAttachment {
                        mime_type: "image/png".to_string(),
                        data_base64: "iVBORw0KGgo=".to_string(),
                        filename: Some("banner.png".to_string()),
                    },
                    DecisionAttachment {
                        mime_type: "application/pdf".to_string(),
                        data_base64: "JVBERi0xLjQ=".to_string(),
                        filename: Some("invoice.pdf".to_string()),
                    },
                ],
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(mm_res.category, CAT_UPDATES);
    assert_eq!(mm_res.sub_category.as_deref(), Some(CAT_RECEIPTS));

    // 2. Semantic search reranking orders candidates by score DESC in one single call
    let rerank = router
        .rerank_search_candidates(
            "chicago hotel receipt",
            &[
                SearchCandidateInput {
                    thread_id: "t-coffee".to_string(),
                    subject: "Coffee chat".to_string(),
                    sender: "alex@example.com".to_string(),
                    snippet: "Are you free Tuesday?".to_string(),
                    date_hint: "2026-12-18".to_string(),
                },
                SearchCandidateInput {
                    thread_id: "t-hyatt".to_string(),
                    subject: "Your Park Hyatt folio".to_string(),
                    sender: "billing@hyatt.example".to_string(),
                    snippet: "Final hotel bill $618.40 in Chicago".to_string(),
                    date_hint: "2026-12-10".to_string(),
                },
                SearchCandidateInput {
                    thread_id: "t-flight".to_string(),
                    subject: "Flight ORD->SFO".to_string(),
                    sender: "united@airline.example".to_string(),
                    snippet: "Departing Chicago O'Hare".to_string(),
                    date_hint: "2026-12-09".to_string(),
                },
            ],
        )
        .await
        .unwrap();

    assert_eq!(rerank.ranked.len(), 3);
    assert_eq!(rerank.ranked[0].thread_id, "t-hyatt");
    assert_eq!(rerank.ranked[1].thread_id, "t-flight");
    assert_eq!(rerank.ranked[2].thread_id, "t-coffee");
    assert_eq!(rerank.input_tokens, Some(410));
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn fresh_default_config_classifier_makes_zero_network_requests() {
    use hearth_classify::InMemoryNetworkLogSink;

    let cfg = AppConfig::default();
    let secrets = Arc::new(InMemorySecretStore::new());
    let log = Arc::new(InMemoryNetworkLogSink::new());
    let router = ClassifierRouter::new(cfg, secrets, log.clone()).unwrap();

    let input = RuleInput {
        from_address: "colleague@example.com".to_string(),
        subject: "Quick question about the roadmap".to_string(),
        body_excerpt: "Can you share your thoughts on Q3 priorities?".to_string(),
        ..RuleInput::default()
    };
    let result = router
        .classify_thread(
            &input,
            &[],
            ClassifyThreadOptions {
                mode: ClassificationMode::LocalFallback,
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();

    assert!(
        log.entries().unwrap().is_empty(),
        "fresh default config must make zero network requests (especially to private LAN addresses)"
    );
    assert!(!result.category.is_empty());
}
