use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use hearth_core::{
    classifier_profile_privacy_badge, validate_config, AppConfig, ClassifierProfileKind, Database,
    DecisionProvider, DecisionRequest, DecisionResponse, DecisionTaskKind, HealthStatus,
    HearthError, PrivacyBadge, ProviderHealth, Result as CoreResult, SecretStore,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{ClassifyError, ClassifyResult};
use crate::http::{with_call_context, ClassifyCallContext};
use crate::network_log::{DatabaseNetworkLogSink, NetworkLogSink};
use crate::providers::build_provider;

/// Context passed to `CloudFallbackApprover` when falling back from a non-cloud
/// active profile to a cloud fallback profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloudFallbackPrompt {
    pub active_profile_id: String,
    pub fallback_profile_id: String,
    pub host: String,
    pub privacy_badge: PrivacyBadge,
    pub request_id: String,
}

/// Callback consulted before falling back from a non-cloud active profile to a cloud profile
/// when `ask_before_cloud_fallback == true`.
#[async_trait]
pub trait CloudFallbackApprover: Send + Sync {
    async fn approve_cloud_fallback(&self, prompt: &CloudFallbackPrompt) -> bool;
}

/// Default `CloudFallbackApprover` that always denies cloud fallback.
#[derive(Debug, Default, Clone, Copy)]
pub struct DenyCloudFallbackApprover;

#[async_trait]
impl CloudFallbackApprover for DenyCloudFallbackApprover {
    async fn approve_cloud_fallback(&self, _prompt: &CloudFallbackPrompt) -> bool {
        false
    }
}

/// `CloudFallbackApprover` that always approves cloud fallback (primarily for tests).
#[derive(Debug, Default, Clone, Copy)]
pub struct AllowCloudFallbackApprover;

#[async_trait]
impl CloudFallbackApprover for AllowCloudFallbackApprover {
    async fn approve_cloud_fallback(&self, _prompt: &CloudFallbackPrompt) -> bool {
        true
    }
}

/// Closure-backed `CloudFallbackApprover` for tests and lightweight integrations.
pub struct FnCloudFallbackApprover<F>
where
    F: Fn(&CloudFallbackPrompt) -> bool + Send + Sync,
{
    func: F,
}

impl<F> FnCloudFallbackApprover<F>
where
    F: Fn(&CloudFallbackPrompt) -> bool + Send + Sync,
{
    pub fn new(func: F) -> Self {
        Self { func }
    }
}

#[async_trait]
impl<F> CloudFallbackApprover for FnCloudFallbackApprover<F>
where
    F: Fn(&CloudFallbackPrompt) -> bool + Send + Sync,
{
    async fn approve_cloud_fallback(&self, prompt: &CloudFallbackPrompt) -> bool {
        (self.func)(prompt)
    }
}

/// Result of classifying a `DecisionRequest` through `ClassifierRouter`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClassificationOutcome {
    pub response: DecisionResponse,
    /// `None` (leave email unsorted) whenever `response.confidence < min_confidence`
    /// or `response.label` is `None`.
    pub assigned_category: Option<String>,
    pub privacy_badge: PrivacyBadge,
    pub used_fallback: bool,
    pub attempted_profiles: Vec<String>,
}

/// Result of running `[classifier.compare]` across `primary` and `secondary` profiles.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompareReport {
    pub request_id: String,
    pub primary_profile_id: String,
    pub secondary_profile_id: String,
    pub primary_response: DecisionResponse,
    pub secondary_response: DecisionResponse,
    pub primary_outcome: ClassificationOutcome,
    pub secondary_outcome: ClassificationOutcome,
    pub agreed: bool,
    pub primary_latency_ms: u64,
    pub secondary_latency_ms: u64,
    /// `secondary_latency_ms as i64 - primary_latency_ms as i64`
    pub latency_delta_ms: i64,
}

/// Structured comparison telemetry event (contains zero email body text or secrets).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompareTelemetry {
    pub request_id: String,
    pub primary_profile_id: String,
    pub secondary_profile_id: String,
    pub primary_label: Option<String>,
    pub secondary_label: Option<String>,
    pub primary_confidence: f64,
    pub secondary_confidence: f64,
    pub agreed: bool,
    pub primary_latency_ms: u64,
    pub secondary_latency_ms: u64,
    pub latency_delta_ms: i64,
    pub recorded_at: DateTime<Utc>,
}

pub trait CompareTelemetrySink: Send + Sync {
    fn record(&self, event: CompareTelemetry);
}

#[derive(Debug, Default, Clone)]
pub struct InMemoryCompareTelemetrySink {
    events: Arc<Mutex<Vec<CompareTelemetry>>>,
}

impl InMemoryCompareTelemetrySink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn events(&self) -> Vec<CompareTelemetry> {
        self.events
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

impl CompareTelemetrySink for InMemoryCompareTelemetrySink {
    fn record(&self, event: CompareTelemetry) {
        if let Ok(mut guard) = self.events.lock() {
            guard.push(event);
        }
    }
}

/// Detailed result returned by `ClassifierRouter::test_connection_detailed`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConnectionTestReport {
    pub health: ProviderHealth,
    pub sample_response: Option<DecisionResponse>,
}

struct RegisteredProfile {
    kind: ClassifierProfileKind,
    badge: PrivacyBadge,
    provider: Arc<dyn DecisionProvider>,
}

/// Orchestrates `DecisionProvider` profiles with timeouts, fallbacks,
/// `local_only_mode`, `ask_before_cloud_fallback`, `min_confidence`, and compare mode.
pub struct ClassifierRouter {
    config: AppConfig,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    cloud_approver: Arc<dyn CloudFallbackApprover>,
    compare_sink: Option<Arc<dyn CompareTelemetrySink>>,
    profiles: HashMap<String, RegisteredProfile>,
}

impl ClassifierRouter {
    pub fn new(
        config: AppConfig,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> ClassifyResult<Self> {
        Self::with_client(config, secret_store, network_log, crate::http::build_client(Client::builder())?)
    }

    pub fn from_database(
        config: AppConfig,
        secret_store: Arc<dyn SecretStore>,
        db: Database,
    ) -> ClassifyResult<Self> {
        let sink: Arc<dyn NetworkLogSink> = Arc::new(DatabaseNetworkLogSink::new(db));
        Self::new(config, secret_store, sink)
    }

    fn with_client(
        config: AppConfig,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        client: Client,
    ) -> ClassifyResult<Self> {
        validate_config(&config)?;
        let mut profiles = HashMap::new();
        for (profile_id, profile) in &config.classifier.profiles {
            let badge = classifier_profile_privacy_badge(profile)?;
            let provider = build_provider(
                profile_id,
                profile,
                Arc::clone(&secret_store),
                Arc::clone(&network_log),
                client.clone(),
            )?;
            profiles.insert(
                profile_id.clone(),
                RegisteredProfile {
                    kind: profile.kind,
                    badge,
                    provider,
                },
            );
        }

        Ok(Self {
            config,
            secret_store,
            network_log,
            cloud_approver: Arc::new(DenyCloudFallbackApprover),
            compare_sink: None,
            profiles,
        })
    }

    pub fn with_cloud_fallback_approver(
        mut self,
        approver: Arc<dyn CloudFallbackApprover>,
    ) -> Self {
        self.cloud_approver = approver;
        self
    }

    pub fn with_compare_telemetry_sink(mut self, sink: Arc<dyn CompareTelemetrySink>) -> Self {
        self.compare_sink = Some(sink);
        self
    }

    pub fn with_http_builder(self, builder: reqwest::ClientBuilder) -> ClassifyResult<Self> {
        let client = crate::http::build_client(builder)?;
        let mut rebuilt = Self::with_client(
            self.config,
            self.secret_store,
            self.network_log,
            client,
        )?;
        rebuilt.cloud_approver = self.cloud_approver;
        rebuilt.compare_sink = self.compare_sink;
        Ok(rebuilt)
    }

    pub fn config(&self) -> &AppConfig {
        &self.config
    }

    pub fn is_compare_enabled(&self) -> bool {
        self.config
            .classifier
            .compare
            .as_ref()
            .is_some_and(|c| c.enabled)
    }

    pub fn privacy_badge_for_profile(&self, profile_id: &str) -> ClassifyResult<PrivacyBadge> {
        self.get_profile(profile_id).map(|p| p.badge.clone())
    }

    /// Classifies a `DecisionRequest` using `classifier.active` and `classifier.fallback`,
    /// enforcing timeouts, `local_only_mode`, `ask_before_cloud_fallback`, and `min_confidence`.
    pub async fn classify(&self, req: DecisionRequest) -> ClassifyResult<ClassificationOutcome> {
        let active_id = self.config.classifier.active.clone();
        let active_profile = self.get_profile(&active_id)?;
        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));
        let local_only = self.config.privacy.local_only_mode;
        let ask_cloud = self.config.privacy.ask_before_cloud_fallback
            && self.config.classifier.ask_before_cloud_fallback;

        if local_only && active_profile.badge.is_cloud {
            return Err(ClassifyError::LocalOnlyModeBlocked {
                profile_id: active_id,
                host: active_profile.badge.host.clone(),
            });
        }

        let mut attempted = vec![active_id.clone()];
        let mut last_error: Option<ClassifyError> = match self
            .execute_provider(&active_id, &active_profile.provider, req.clone(), timeout, false)
            .await
        {
            Ok(resp) => {
                return Ok(self.build_outcome(
                    resp,
                    active_profile.badge.clone(),
                    false,
                    attempted,
                ));
            }
            Err(err) => Some(err),
        };

        for fallback_id in &self.config.classifier.fallback {
            if fallback_id == &active_id {
                continue;
            }
            let fb_profile = self.get_profile(fallback_id)?;

            if local_only && fb_profile.badge.is_cloud {
                last_error = Some(ClassifyError::LocalOnlyModeBlocked {
                    profile_id: fallback_id.clone(),
                    host: fb_profile.badge.host.clone(),
                });
                continue;
            }

            let mut user_approved = false;
            if !active_profile.badge.is_cloud && fb_profile.badge.is_cloud && ask_cloud {
                let prompt = CloudFallbackPrompt {
                    active_profile_id: active_id.clone(),
                    fallback_profile_id: fallback_id.clone(),
                    host: fb_profile.badge.host.clone(),
                    privacy_badge: fb_profile.badge.clone(),
                    request_id: req.request_id.clone(),
                };
                if !self.cloud_approver.approve_cloud_fallback(&prompt).await {
                    return Err(ClassifyError::CloudFallbackApprovalRequired {
                        profile_id: fallback_id.clone(),
                        host: fb_profile.badge.host.clone(),
                    });
                }
                user_approved = true;
            }

            attempted.push(fallback_id.clone());
            match self
                .execute_provider(
                    fallback_id,
                    &fb_profile.provider,
                    req.clone(),
                    timeout,
                    user_approved,
                )
                .await
            {
                Ok(resp) => {
                    return Ok(self.build_outcome(
                        resp,
                        fb_profile.badge.clone(),
                        true,
                        attempted,
                    ));
                }
                Err(err) => {
                    last_error = Some(err);
                }
            }
        }

        Err(last_error.unwrap_or_else(|| {
            ClassifyError::Core(HearthError::Config(
                "no classifier profiles available".to_string(),
            ))
        }))
    }

    /// Executes both `compare.primary` and `compare.secondary` on the same `DecisionRequest`,
    /// returning a `CompareReport` and recording structured comparison telemetry locally.
    pub async fn compare(&self, req: DecisionRequest) -> ClassifyResult<CompareReport> {
        let compare_cfg = self.config.classifier.compare.as_ref().ok_or_else(|| {
            ClassifyError::Core(HearthError::Config(
                "classifier.compare is not configured".to_string(),
            ))
        })?;
        if !compare_cfg.enabled {
            return Err(ClassifyError::Core(HearthError::Config(
                "classifier.compare.enabled is false".to_string(),
            )));
        }

        let primary_id = compare_cfg.primary.clone();
        let secondary_id = compare_cfg.secondary.clone();
        let primary_profile = self.get_profile(&primary_id)?;
        let secondary_profile = self.get_profile(&secondary_id)?;

        if self.config.privacy.local_only_mode {
            if primary_profile.badge.is_cloud {
                return Err(ClassifyError::LocalOnlyModeBlocked {
                    profile_id: primary_id,
                    host: primary_profile.badge.host.clone(),
                });
            }
            if secondary_profile.badge.is_cloud {
                return Err(ClassifyError::LocalOnlyModeBlocked {
                    profile_id: secondary_id,
                    host: secondary_profile.badge.host.clone(),
                });
            }
        }

        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));
        let req_primary = req.clone();
        let req_secondary = req.clone();

        let ((primary_res, primary_ms), (secondary_res, secondary_ms)) = tokio::join!(
            async {
                let start = Instant::now();
                let res = self
                    .execute_provider(
                        &primary_id,
                        &primary_profile.provider,
                        req_primary,
                        timeout,
                        false,
                    )
                    .await;
                (res, start.elapsed().as_millis() as u64)
            },
            async {
                let start = Instant::now();
                let res = self
                    .execute_provider(
                        &secondary_id,
                        &secondary_profile.provider,
                        req_secondary,
                        timeout,
                        false,
                    )
                    .await;
                (res, start.elapsed().as_millis() as u64)
            }
        );

        let primary_response = primary_res?;
        let secondary_response = secondary_res?;

        let primary_outcome = self.build_outcome(
            primary_response.clone(),
            primary_profile.badge.clone(),
            false,
            vec![primary_id.clone()],
        );
        let secondary_outcome = self.build_outcome(
            secondary_response.clone(),
            secondary_profile.badge.clone(),
            false,
            vec![secondary_id.clone()],
        );

        let agreed = primary_response.label.is_some()
            && primary_response.label == secondary_response.label;
        let latency_delta_ms = secondary_ms as i64 - primary_ms as i64;

        let telemetry = CompareTelemetry {
            request_id: req.request_id.clone(),
            primary_profile_id: primary_id.clone(),
            secondary_profile_id: secondary_id.clone(),
            primary_label: primary_response.label.clone(),
            secondary_label: secondary_response.label.clone(),
            primary_confidence: primary_response.confidence,
            secondary_confidence: secondary_response.confidence,
            agreed,
            primary_latency_ms: primary_ms,
            secondary_latency_ms: secondary_ms,
            latency_delta_ms,
            recorded_at: Utc::now(),
        };
        tracing::info!(
            target: "hearth_classify::compare",
            request_id = %telemetry.request_id,
            primary_profile = %telemetry.primary_profile_id,
            secondary_profile = %telemetry.secondary_profile_id,
            primary_label = ?telemetry.primary_label,
            secondary_label = ?telemetry.secondary_label,
            primary_confidence = telemetry.primary_confidence,
            secondary_confidence = telemetry.secondary_confidence,
            agreed = telemetry.agreed,
            primary_latency_ms = telemetry.primary_latency_ms,
            secondary_latency_ms = telemetry.secondary_latency_ms,
            latency_delta_ms = telemetry.latency_delta_ms,
            "classifier comparison completed"
        );
        if let Some(sink) = &self.compare_sink {
            sink.record(telemetry);
        }

        Ok(CompareReport {
            request_id: req.request_id,
            primary_profile_id: primary_id,
            secondary_profile_id: secondary_id,
            primary_response,
            secondary_response,
            primary_outcome,
            secondary_outcome,
            agreed,
            primary_latency_ms: primary_ms,
            secondary_latency_ms: secondary_ms,
            latency_delta_ms,
        })
    }

    /// Checks `health()` and runs a synthetic sample `DecisionRequest` for the Settings UI.
    pub async fn test_connection(&self, profile_id: &str) -> ClassifyResult<ProviderHealth> {
        Ok(self.test_connection_detailed(profile_id).await?.health)
    }

    /// Checks `health()` and runs a synthetic sample `DecisionRequest`, returning both
    /// `ProviderHealth` (with measured `latency_ms` and sample label/confidence) and the
    /// optional sample `DecisionResponse`.
    pub async fn test_connection_detailed(
        &self,
        profile_id: &str,
    ) -> ClassifyResult<ConnectionTestReport> {
        let profile = self.get_profile(profile_id)?;
        if self.config.privacy.local_only_mode && profile.badge.is_cloud {
            return Err(ClassifyError::LocalOnlyModeBlocked {
                profile_id: profile_id.to_string(),
                host: profile.badge.host.clone(),
            });
        }

        match profile.kind {
            ClassifierProfileKind::Off => {
                let health = profile.provider.health().await?;
                return Ok(ConnectionTestReport {
                    health,
                    sample_response: None,
                });
            }
            ClassifierProfileKind::Logprob => {
                let health = profile.provider.health().await?;
                return Ok(ConnectionTestReport {
                    health,
                    sample_response: None,
                });
            }
            ClassifierProfileKind::Jev | ClassifierProfileKind::JevCompatible => {}
        }

        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));
        let health_check = with_call_context(
            ClassifyCallContext {
                user_approved: false,
                timeout: Some(timeout),
            },
            tokio::time::timeout(timeout, profile.provider.health()),
        )
        .await;

        let health_status_hint = match health_check {
            Ok(Ok(h)) => h,
            Ok(Err(err)) => ProviderHealth {
                provider_id: profile_id.to_string(),
                status: HealthStatus::Unavailable,
                latency_ms: None,
                message: Some(err.to_string()),
                checked_at: Utc::now(),
            },
            Err(_) => ProviderHealth {
                provider_id: profile_id.to_string(),
                status: HealthStatus::Unavailable,
                latency_ms: Some(timeout.as_millis() as u64),
                message: Some(format!("health check timed out after {}ms", timeout.as_millis())),
                checked_at: Utc::now(),
            },
        };

        // If health failed for reasons other than a missing `/health` route (HTTP 404),
        // fail fast instead of burning a second timeout on the sample request.
        let health_is_missing_route = health_status_hint
            .message
            .as_deref()
            .is_some_and(|m| m.contains("HTTP 404"));
        if health_status_hint.status == HealthStatus::Unavailable && !health_is_missing_route {
            return Ok(ConnectionTestReport {
                health: health_status_hint,
                sample_response: None,
            });
        }

        let sample_req = synthetic_connection_test_request();
        let sample_start = Instant::now();
        let sample_res = self
            .execute_provider(profile_id, &profile.provider, sample_req, timeout, false)
            .await;
        let sample_latency_ms = sample_start.elapsed().as_millis() as u64;

        match sample_res {
            Ok(resp) => {
                let status = match health_status_hint.status {
                    HealthStatus::Degraded => HealthStatus::Degraded,
                    _ => HealthStatus::Healthy,
                };
                let label_display = resp.label.as_deref().unwrap_or("none");
                let msg = format!(
                    "Sample: {label_display} ({:.0}%)",
                    resp.confidence * 100.0
                );
                Ok(ConnectionTestReport {
                    health: ProviderHealth {
                        provider_id: profile_id.to_string(),
                        status,
                        latency_ms: Some(sample_latency_ms),
                        message: Some(msg),
                        checked_at: Utc::now(),
                    },
                    sample_response: Some(resp),
                })
            }
            Err(err) => {
                let latency_ms = health_status_hint.latency_ms;
                Ok(ConnectionTestReport {
                    health: ProviderHealth {
                        provider_id: profile_id.to_string(),
                        status: HealthStatus::Unavailable,
                        latency_ms,
                        message: Some(err.to_string()),
                        checked_at: Utc::now(),
                    },
                    sample_response: None,
                })
            }
        }
    }

    fn get_profile(&self, profile_id: &str) -> ClassifyResult<&RegisteredProfile> {
        self.profiles.get(profile_id).ok_or_else(|| {
            ClassifyError::Core(HearthError::NotFound(format!(
                "classifier profile '{profile_id}' not found"
            )))
        })
    }

    async fn execute_provider(
        &self,
        profile_id: &str,
        provider: &Arc<dyn DecisionProvider>,
        req: DecisionRequest,
        timeout: Duration,
        user_approved: bool,
    ) -> ClassifyResult<DecisionResponse> {
        let ctx = ClassifyCallContext {
            user_approved,
            timeout: Some(timeout),
        };
        let res = with_call_context(ctx, async {
            tokio::time::timeout(timeout, provider.decide(req)).await
        })
        .await;

        match res {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(err)) => Err(ClassifyError::Core(err)),
            Err(_) => Err(ClassifyError::Timeout {
                profile_id: profile_id.to_string(),
                timeout_ms: timeout.as_millis() as u64,
            }),
        }
    }

    fn build_outcome(
        &self,
        response: DecisionResponse,
        privacy_badge: PrivacyBadge,
        used_fallback: bool,
        attempted_profiles: Vec<String>,
    ) -> ClassificationOutcome {
        let assigned_category = if response.confidence >= self.config.classifier.min_confidence {
            response.label.clone()
        } else {
            None
        };
        ClassificationOutcome {
            response,
            assigned_category,
            privacy_badge,
            used_fallback,
            attempted_profiles,
        }
    }
}

fn synthetic_connection_test_request() -> DecisionRequest {
    DecisionRequest {
        request_id: format!("healthcheck-{}", Uuid::new_v4()),
        task: DecisionTaskKind::Choice,
        question: "Which inbox category fits this synthetic connection check?".to_string(),
        input_text: "From: billing@example.invalid\nSubject: Synthetic Invoice #1001".to_string(),
        labels: vec![
            "important".to_string(),
            "needs-reply".to_string(),
            "newsletters".to_string(),
            "receipts".to_string(),
            "notifications".to_string(),
            "spam".to_string(),
        ],
        context: None,
    }
}

impl std::fmt::Debug for ClassifierRouter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClassifierRouter")
            .field("active", &self.config.classifier.active)
            .field("fallback", &self.config.classifier.fallback)
            .field("profiles", &self.profiles.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Helper to convert a `CoreResult<T>` into `ClassifyResult<T>`.
#[allow(dead_code)]
fn _assert_core_compat<T>(r: CoreResult<T>) -> ClassifyResult<T> {
    r.map_err(ClassifyError::from)
}
