use std::collections::HashMap;
use std::time::Instant;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use uuid::Uuid;

use hearth_classify::{
    build_model_input, evaluate_fallback_tab_rules, evaluate_needs_reply,
    evaluate_updates_sub_label_rules, normalize_category_slug, normalize_top_level_tab,
    normalize_updates_sub_label, ClassifierRouter, RuleEvalOptions, RuleInput, CAT_PRIMARY,
    CAT_SPAM, CAT_UPDATES, FALLBACK_MODEL_LABELS,
};
use hearth_core::{
    classifier_profile_privacy_badge, offline_privacy_badge, Category, ClassifierProfileKind,
    DecisionRequest, DecisionTaskKind, LabelScore, PrivacyBadge,
};

use crate::commands::{emit_new_network_logs, HearthEventSink, TauriEventSink};
use crate::state::AppState;

/// Input for the ephemeral Settings -> AI Classification test area.
/// Never reads or mutates real inbox threads or sender rules.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestClassifySampleRequest {
    #[serde(default)]
    pub from_address: String,
    pub subject: String,
    #[serde(default)]
    pub body_excerpt: String,
    /// Primary profile ID to run. Defaults to `config.classifier.active`.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Optional second profile ID to run side-by-side in Compare mode.
    #[serde(default)]
    pub compare_profile_id: Option<String>,
}

/// Outcome for a single profile evaluated in the Classifier Test Area.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClassifierLabProfileResult {
    pub profile_id: String,
    pub kind: ClassifierProfileKind,
    pub model: String,
    /// Resolved top-level category (`primary`, `social`, `promotions`, `updates`, `forums`, `spam`),
    /// or `None` if the request errored or fell below `min_confidence`.
    pub category: Option<String>,
    /// Optional Updates sub-label when known (`receipts`, `shipping`, `security`, `notifications`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category: Option<String>,
    /// Raw label returned by the model or rule engine before threshold filtering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_label: Option<String>,
    pub confidence: f64,
    pub latency_ms: u64,
    pub source: String,
    pub privacy_badge: PrivacyBadge,
    pub leaves_device: bool,
    pub below_min_confidence: bool,
    #[serde(default)]
    pub scores: Vec<LabelScore>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Response returned by `test_classify_sample`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TestClassifySampleResult {
    pub primary: ClassifierLabProfileResult,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary: Option<ClassifierLabProfileResult>,
    /// Present in compare mode: `true` when both profiles succeeded and returned the same category.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agreed: Option<bool>,
    /// Present in compare mode: `secondary.latency_ms - primary.latency_ms`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_delta_ms: Option<i64>,
    pub needs_reply: bool,
    pub min_confidence: f64,
    pub network_entries_logged: usize,
}

fn build_lab_classification_context(categories: &[Category]) -> Option<Value> {
    let mut descriptions = serde_json::Map::new();
    for cat in categories {
        if let Some(desc) = cat
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            descriptions.insert(
                cat.slug.clone(),
                Value::String(format!("{} — {}", cat.name, desc)),
            );
        }
    }
    if descriptions.is_empty() {
        None
    } else {
        Some(serde_json::json!({ "label_descriptions": descriptions }))
    }
}

fn evaluate_off_profile_locally(
    profile_id: &str,
    input: &RuleInput,
) -> ClassifierLabProfileResult {
    let started = Instant::now();
    let (category, sub_category, source, confidence) =
        if let Some(dec) = evaluate_fallback_tab_rules(input, &[]) {
            let sub = if dec.tab == CAT_UPDATES {
                dec.sub_category.or_else(|| {
                    evaluate_updates_sub_label_rules(input, &[]).map(|u| u.category)
                })
            } else {
                None
            };
            (dec.tab, sub, "rules".to_string(), 1.0)
        } else {
            (CAT_PRIMARY.to_string(), None, "fallback".to_string(), 0.0)
        };

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let scores = vec![LabelScore {
        label: category.clone(),
        probability: confidence,
    }];

    ClassifierLabProfileResult {
        profile_id: profile_id.to_string(),
        kind: ClassifierProfileKind::Off,
        model: "local-rules".to_string(),
        category: Some(category.clone()),
        sub_category,
        raw_label: Some(category),
        confidence,
        latency_ms: elapsed_ms,
        source,
        privacy_badge: offline_privacy_badge(),
        leaves_device: false,
        below_min_confidence: false,
        scores,
        error: None,
    }
}

async fn run_single_lab_profile(
    router: &ClassifierRouter,
    profile_id: &str,
    input: &RuleInput,
    context: Option<Value>,
) -> ClassifierLabProfileResult {
    let cfg = router.config();
    let Some(profile_cfg) = cfg.classifier.profiles.get(profile_id) else {
        return ClassifierLabProfileResult {
            profile_id: profile_id.to_string(),
            kind: ClassifierProfileKind::Off,
            model: String::new(),
            category: None,
            sub_category: None,
            raw_label: None,
            confidence: 0.0,
            latency_ms: 0,
            source: "error".to_string(),
            privacy_badge: offline_privacy_badge(),
            leaves_device: false,
            below_min_confidence: false,
            scores: Vec::new(),
            error: Some(format!("Unknown classifier profile '{profile_id}'")),
        };
    };

    if profile_cfg.kind == ClassifierProfileKind::Off {
        return evaluate_off_profile_locally(profile_id, input);
    }

    let badge = classifier_profile_privacy_badge(profile_cfg)
        .unwrap_or_else(|_| offline_privacy_badge());
    let fallback_model = profile_cfg.model.clone().unwrap_or_default();

    let req = DecisionRequest {
        request_id: Uuid::new_v4().to_string(),
        task: DecisionTaskKind::Choice,
        question: "Which inbox tab best matches this email? Choose one of: primary, social, promotions, updates, forums, or spam (use 'spam' only for unsolicited bulk junk, phishing, scams, or spoofed senders).".to_string(),
        input_text: build_model_input(input),
        labels: FALLBACK_MODEL_LABELS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        context,
    };

    let started = Instant::now();
    match router.classify_single_profile(profile_id, req).await {
        Ok(outcome) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let latency_ms = if outcome.response.latency_ms > 0 {
                outcome.response.latency_ms
            } else {
                elapsed_ms
            };
            let raw_label = outcome.response.label.clone();
            let below_min_confidence =
                raw_label.is_some() && outcome.assigned_category.is_none();

            let (category, sub_category) = match outcome.assigned_category.as_deref() {
                Some(label) if normalize_category_slug(label) == Some(CAT_SPAM) => {
                    (Some(CAT_SPAM.to_string()), None)
                }
                Some(label) => {
                    if let Some(sub) = normalize_updates_sub_label(label) {
                        (Some(CAT_UPDATES.to_string()), Some(sub.to_string()))
                    } else if let Some(tab) = normalize_top_level_tab(label) {
                        let sub = if tab == CAT_UPDATES {
                            evaluate_updates_sub_label_rules(input, &[]).map(|u| u.category)
                        } else {
                            None
                        };
                        (Some(tab.to_string()), sub)
                    } else {
                        (Some(label.to_string()), None)
                    }
                }
                None => (None, None),
            };

            ClassifierLabProfileResult {
                profile_id: profile_id.to_string(),
                kind: profile_cfg.kind,
                model: if outcome.response.model.trim().is_empty() {
                    fallback_model
                } else {
                    outcome.response.model
                },
                category,
                sub_category,
                raw_label,
                confidence: outcome.response.confidence,
                latency_ms,
                source: "model".to_string(),
                privacy_badge: outcome.privacy_badge,
                leaves_device: outcome.response.leaves_device,
                below_min_confidence,
                scores: outcome.response.scores,
                error: None,
            }
        }
        Err(err) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            ClassifierLabProfileResult {
                profile_id: profile_id.to_string(),
                kind: profile_cfg.kind,
                model: fallback_model,
                category: None,
                sub_category: None,
                raw_label: None,
                confidence: 0.0,
                latency_ms: elapsed_ms,
                source: "error".to_string(),
                privacy_badge: badge,
                leaves_device: false,
                below_min_confidence: false,
                scores: Vec::new(),
                error: Some(err.to_string()),
            }
        }
    }
}

/// Core implementation of `test_classify_sample`.
///
/// Ephemeral & read-only:
/// - Never reads inbox threads or writes to `threads` or `sender_rules`.
/// - Logs every remote model call into `network_log` and emits `hearth://network-logged`.
pub async fn test_classify_sample_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: TestClassifySampleRequest,
) -> Result<TestClassifySampleResult, String> {
    let subject = req.subject.trim().to_string();
    let body_excerpt = req.body_excerpt.trim().to_string();
    if subject.is_empty() && body_excerpt.is_empty() {
        return Err("Enter a subject or message excerpt to test classification.".to_string());
    }

    let cfg = state.read_config()?;
    let primary_id = req
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| cfg.classifier.active.clone());

    if !cfg.classifier.profiles.contains_key(&primary_id) {
        return Err(format!("Unknown classifier profile '{primary_id}'"));
    }

    let compare_id = req
        .compare_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if let Some(ref cid) = compare_id {
        if !cfg.classifier.profiles.contains_key(cid) {
            return Err(format!("Unknown comparison classifier profile '{cid}'"));
        }
    }

    let rule_input = RuleInput {
        account_id: None,
        from_address: req.from_address.trim().to_string(),
        subject,
        body_excerpt,
        headers: HashMap::new(),
        label_ids: Vec::new(),
        has_user_sent_message: false,
        latest_message_is_from_user: false,
    };

    let needs_reply = evaluate_needs_reply(&rule_input, &[], RuleEvalOptions::default()).needs_reply;
    let categories = if state.is_storage_ready() {
        state.db.list_categories().unwrap_or_default()
    } else {
        Vec::new()
    };
    let context = build_lab_classification_context(&categories);

    // Use the standard classifier router (not keyless-silenced) so the test area reports
    // explicit missing-key / local-only errors per profile instead of silently skipping them.
    let router = state
        .classifier_router(Some(&primary_id))
        .map_err(|e| e.to_string())?;
    let started_at = Utc::now();

    let (primary, secondary) = if let Some(secondary_id) = compare_id {
        let (p, s) = tokio::join!(
            run_single_lab_profile(&router, &primary_id, &rule_input, context.clone()),
            run_single_lab_profile(&router, &secondary_id, &rule_input, context)
        );
        (p, Some(s))
    } else {
        let p = run_single_lab_profile(&router, &primary_id, &rule_input, context).await;
        (p, None)
    };

    let logged_entries = if state.is_storage_ready() {
        emit_new_network_logs(state, sink, started_at)
    } else {
        Vec::new()
    };

    let (agreed, latency_delta_ms) = match &secondary {
        Some(sec) => {
            let agreed_val = primary.error.is_none()
                && sec.error.is_none()
                && primary.category.is_some()
                && primary.category == sec.category;
            let delta = sec.latency_ms as i64 - primary.latency_ms as i64;
            (Some(agreed_val), Some(delta))
        }
        None => (None, None),
    };

    Ok(TestClassifySampleResult {
        primary,
        secondary,
        agreed,
        latency_delta_ms,
        needs_reply,
        min_confidence: cfg.classifier.min_confidence,
        network_entries_logged: logged_entries.len(),
    })
}

#[tauri::command]
pub async fn test_classify_sample(
    app: AppHandle,
    state: State<'_, AppState>,
    req: TestClassifySampleRequest,
) -> Result<TestClassifySampleResult, String> {
    let sink = TauriEventSink::new(app);
    test_classify_sample_with_sink(&state, &sink, req).await
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use hearth_core::{ClassifierProfile, InMemorySecretStore};
    use hearth_ops::{
        OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
    };

    use super::*;
    use crate::events::{
        ConfigUpdatedEvent, NetworkLoggedEvent, ProviderHealthEvent, SyncProgressEvent,
    };

    #[derive(Default)]
    struct TestSink {
        network_logs: Mutex<Vec<NetworkLoggedEvent>>,
    }

    impl OpEventSink for TestSink {
        fn on_thread_updated(&self, _event: OpsThreadUpdatedEvent) {}
        fn on_op_status(&self, _event: OpsStatusEvent) {}
    }

    impl HearthEventSink for TestSink {
        fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
        fn emit_network_logged(&self, event: NetworkLoggedEvent) {
            self.network_logs.lock().unwrap().push(event);
        }
        fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
        fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
    }

    async fn spawn_mock_classifier(label: &'static str, confidence: f64) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock classifier");
        let addr = listener.local_addr().expect("mock addr");
        let body = serde_json::json!({
            "label": label,
            "confidence": confidence,
            "scores": [
                { "label": label, "probability": confidence }
            ]
        })
        .to_string();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn off_profile_runs_local_rules_with_zero_network_calls_and_zero_db_mutations() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-classifier-lab-off-{}",
            uuid::Uuid::new_v4()
        ));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let sink = TestSink::default();

        let result = test_classify_sample_with_sink(
            &state,
            &sink,
            TestClassifySampleRequest {
                from_address: "orders@example.com".to_string(),
                subject: "Your receipt for order #4821".to_string(),
                body_excerpt: "Total charged: $42.00. Invoice attached.".to_string(),
                profile_id: Some("off".to_string()),
                compare_profile_id: None,
            },
        )
        .await
        .expect("off profile sample test succeeds");

        assert_eq!(result.primary.profile_id, "off");
        assert_eq!(result.primary.category.as_deref(), Some("updates"));
        assert_eq!(result.primary.sub_category.as_deref(), Some("receipts"));
        assert!(!result.primary.leaves_device);
        assert!(result.secondary.is_none());
        assert!(result.agreed.is_none());
        assert_eq!(result.network_entries_logged, 0);
        assert!(state.db.list_network_log(50).unwrap().is_empty());
        assert!(sink.network_logs.lock().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn compare_mode_runs_two_profiles_side_by_side_and_logs_network_calls() {
        let url_a = spawn_mock_classifier("updates", 0.94).await;
        let url_b = spawn_mock_classifier("promotions", 0.81).await;

        let dir = std::env::temp_dir().join(format!(
            "hearth-classifier-lab-compare-{}",
            uuid::Uuid::new_v4()
        ));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let sink = TestSink::default();

        let mut cfg = state.read_config().expect("read cfg");
        cfg.classifier.profiles.insert(
            "mock_a".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(url_a),
                model: Some("clef-a".to_string()),
                keychain_item: None,
            },
        );
        cfg.classifier.profiles.insert(
            "mock_b".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(url_b),
                model: Some("clef-b".to_string()),
                keychain_item: None,
            },
        );
        cfg.classifier.active = "mock_a".to_string();
        state.update_config(cfg).expect("save cfg");

        let result = test_classify_sample_with_sink(
            &state,
            &sink,
            TestClassifySampleRequest {
                from_address: "billing@example.com".to_string(),
                subject: "Monthly statement ready".to_string(),
                body_excerpt: "Your synthetic statement for April is available.".to_string(),
                profile_id: Some("mock_a".to_string()),
                compare_profile_id: Some("mock_b".to_string()),
            },
        )
        .await
        .expect("compare sample succeeds");

        assert_eq!(result.primary.category.as_deref(), Some("updates"));
        assert!((result.primary.confidence - 0.94).abs() < 1e-6);
        let secondary = result.secondary.expect("secondary present");
        assert_eq!(secondary.category.as_deref(), Some("promotions"));
        assert!((secondary.confidence - 0.81).abs() < 1e-6);
        assert_eq!(result.agreed, Some(false));
        assert!(result.latency_delta_ms.is_some());

        // Both loopback HTTP calls must appear in network_log and emit hearth://network-logged.
        let logs = state.db.list_network_log(50).expect("list_network_log");
        assert_eq!(logs.len(), 2);
        assert_eq!(result.network_entries_logged, 2);
        assert_eq!(sink.network_logs.lock().unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn compare_mode_reports_local_only_block_per_profile_without_failing_other_profile() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-classifier-lab-local-only-{}",
            uuid::Uuid::new_v4()
        ));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let sink = TestSink::default();

        let mut cfg = state.read_config().expect("read cfg");
        cfg.privacy.local_only_mode = true;
        state.update_config(cfg).expect("save local_only cfg");

        let result = test_classify_sample_with_sink(
            &state,
            &sink,
            TestClassifySampleRequest {
                from_address: "security@example.com".to_string(),
                subject: "New sign-in detected".to_string(),
                body_excerpt: "A new device signed in to your synthetic account.".to_string(),
                profile_id: Some("off".to_string()),
                compare_profile_id: Some("jev".to_string()),
            },
        )
        .await
        .expect("partial compare succeeds");

        assert_eq!(result.primary.category.as_deref(), Some("updates"));
        assert!(result.primary.error.is_none());

        let secondary = result.secondary.expect("secondary present");
        assert!(secondary.category.is_none());
        assert!(secondary
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("local-only mode"));
        assert_eq!(result.agreed, Some(false));
        assert_eq!(result.network_entries_logged, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
