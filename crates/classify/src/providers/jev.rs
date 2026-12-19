use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::config::{resolve_jev_base_url, resolve_jev_model};
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HealthStatus, HearthError,
    MultiDecisionRequest, MultiDecisionResponse, ProviderHealth, Result, SecretStore,
};
use reqwest::Client;
use serde_json::{json, Value};

use crate::http::{execute_logged_request, join_endpoint_url};
use crate::network_log::{privacy_badge_for_url, NetworkLogSink};
use crate::providers::common::{
    check_remote_health, extract_error_detail, label_criterion_description,
    parse_multi_decision_response, parse_native_jev_response, read_optional_secret,
    serialize_multi_questions, RemoteDecisionPayload,
};

pub const DEFAULT_JEV_DECIDE_PATH: &str = "/v1/decide";
pub const DEFAULT_JEV_SYSTEMONE_PATH: &str = "/v1/systemone";
pub const DEFAULT_JEV_HEALTH_PATH: &str = "/v1/models";
pub const DEFAULT_JEV_MODEL: &str = hearth_core::config::DEFAULT_JEV_MODEL;
pub const DEFAULT_JEV_KEYCHAIN_ITEM: &str = "hearth.jev";

/// Hosted Jev classifier provider (`kind = "jev"`).
///
/// Reads its API key exclusively from `SecretStore` using `keychain_item`
/// and sends Bearer auth. Computes `leaves_device()` strictly from `base_url`.
pub struct JevProvider {
    id: String,
    base_url: String,
    decide_path: String,
    health_path: String,
    model: String,
    keychain_item: Option<String>,
    leaves_device: bool,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: Client,
}

impl JevProvider {
    pub fn new(
        id: impl Into<String>,
        base_url: Option<String>,
        model: Option<String>,
        keychain_item: Option<String>,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> Result<Self> {
        Self::with_http_builder(
            id,
            base_url,
            model,
            keychain_item,
            secret_store,
            network_log,
            Client::builder(),
        )
    }

    pub fn with_http_builder(
        id: impl Into<String>,
        base_url: Option<String>,
        model: Option<String>,
        keychain_item: Option<String>,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        builder: reqwest::ClientBuilder,
    ) -> Result<Self> {
        let client = crate::http::build_client(builder)?;
        Self::with_client(id, base_url, model, keychain_item, secret_store, network_log, client)
    }

    pub(crate) fn with_client(
        id: impl Into<String>,
        base_url: Option<String>,
        model: Option<String>,
        keychain_item: Option<String>,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        client: Client,
    ) -> Result<Self> {
        let base_url = resolve_jev_base_url(base_url.as_deref()).to_string();
        let badge = privacy_badge_for_url(&base_url)?;
        Ok(Self {
            id: id.into(),
            base_url,
            decide_path: DEFAULT_JEV_SYSTEMONE_PATH.to_string(),
            health_path: DEFAULT_JEV_HEALTH_PATH.to_string(),
            model: resolve_jev_model(model.as_deref()).to_string(),
            keychain_item: keychain_item
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| Some(DEFAULT_JEV_KEYCHAIN_ITEM.to_string())),
            leaves_device: badge.leaves_device,
            secret_store,
            network_log,
            client,
        })
    }

    /// Configures the endpoint path (`/v1/decide` or `/v1/systemone`).
    pub fn with_decide_path(mut self, path: impl Into<String>) -> Self {
        self.decide_path = path.into();
        self
    }

    pub fn with_health_path(mut self, path: impl Into<String>) -> Self {
        self.health_path = path.into();
        self
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn decide_path(&self) -> &str {
        &self.decide_path
    }
}

#[async_trait]
impl DecisionProvider for JevProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse> {
        let token = read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            true,
            &self.id,
        )?
        .ok_or_else(|| HearthError::SecretStore("missing Jev API key".to_string()))?;

        let url = join_endpoint_url(&self.base_url, &self.decide_path)?;
        let body = if url.path().ends_with("/v1/systemone") {
            let mut criteria: BTreeMap<&str, Value> = BTreeMap::new();
            for label in &req.labels {
                criteria.insert(
                    label.as_str(),
                    Value::String(label_criterion_description(label, req.context.as_ref())),
                );
            }
            let payload = json!({
                "model": self.model,
                "state": req.input_text,
                "questions": {
                    "category": {
                        "type": "choice",
                        "instructions": req.question,
                        "criteria": criteria,
                    }
                }
            });
            serde_json::to_vec(&payload)
                .map_err(|e| HearthError::Serialization(format!("failed to encode request: {e}")))?
        } else {
            let payload = RemoteDecisionPayload {
                request_id: &req.request_id,
                task: req.task,
                question: &req.question,
                input_text: &req.input_text,
                labels: &req.labels,
                context: &req.context,
                model: Some(&self.model),
            };
            serde_json::to_vec(&payload)
                .map_err(|e| HearthError::Serialization(format!("failed to encode request: {e}")))?
        };

        let resp = execute_logged_request(
            &self.client,
            &self.network_log,
            &self.id,
            reqwest::Method::POST,
            &url,
            Some(&token),
            Some(body),
        )
        .await?;

        if !(200..300).contains(&resp.status) {
            let detail = extract_error_detail(&resp.body);
            let message = match detail {
                Some(msg) => format!("Jev API returned HTTP {}: {msg}", resp.status),
                None => format!("Jev API returned HTTP {}", resp.status),
            };
            return Err(HearthError::Provider {
                provider: self.id.clone(),
                message,
            });
        }

        parse_native_jev_response(
            &self.id,
            &self.model,
            self.leaves_device,
            &req,
            &resp.body,
            resp.duration_ms,
        )
    }

    async fn health(&self) -> Result<ProviderHealth> {
        let token = match read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            true,
            &self.id,
        ) {
            Ok(tok) => tok,
            Err(err) => {
                return Ok(ProviderHealth {
                    provider_id: self.id.clone(),
                    status: HealthStatus::Unavailable,
                    latency_ms: Some(0),
                    message: Some(err.to_string()),
                    checked_at: Utc::now(),
                });
            }
        };

        check_remote_health(
            &self.client,
            &self.network_log,
            &self.id,
            &self.base_url,
            &self.health_path,
            token.as_deref(),
        )
        .await
    }

    fn leaves_device(&self) -> bool {
        self.leaves_device
    }

    fn supports_multi_question(&self) -> bool {
        self.decide_path.ends_with("/v1/systemone")
    }

    async fn decide_multi(&self, req: MultiDecisionRequest) -> Result<MultiDecisionResponse> {
        if !self.supports_multi_question() {
            return Err(HearthError::Unsupported(format!(
                "Jev provider '{}' endpoint '{}' does not support multi-question decisions",
                self.id, self.decide_path
            )));
        }
        let token = read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            true,
            &self.id,
        )?
        .ok_or_else(|| HearthError::SecretStore("missing Jev API key".to_string()))?;

        let url = join_endpoint_url(&self.base_url, &self.decide_path)?;
        let questions = serialize_multi_questions(&req.questions, false);
        let payload = json!({
            "model": self.model,
            "state": req.input_text,
            "questions": questions,
        });
        let body = serde_json::to_vec(&payload)
            .map_err(|e| HearthError::Serialization(format!("failed to encode request: {e}")))?;

        let resp = execute_logged_request(
            &self.client,
            &self.network_log,
            &self.id,
            reqwest::Method::POST,
            &url,
            Some(&token),
            Some(body),
        )
        .await?;

        if !(200..300).contains(&resp.status) {
            let detail = extract_error_detail(&resp.body);
            let message = match detail {
                Some(msg) => format!("Jev API returned HTTP {}: {msg}", resp.status),
                None => format!("Jev API returned HTTP {}", resp.status),
            };
            return Err(HearthError::Provider {
                provider: self.id.clone(),
                message,
            });
        }

        parse_multi_decision_response(
            &self.id,
            &self.model,
            self.leaves_device,
            &req,
            &resp.body,
            resp.duration_ms,
        )
    }
}
