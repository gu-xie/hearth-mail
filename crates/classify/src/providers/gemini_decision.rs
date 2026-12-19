use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HealthStatus, HearthError,
    MultiDecisionRequest, MultiDecisionResponse, ProviderHealth, Result, SecretStore,
    DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_DECISION_MODEL,
};
use reqwest::Client;
use serde_json::{json, Value};

use crate::http::{execute_logged_request_with_headers, join_endpoint_url};
use crate::network_log::{privacy_badge_for_url, NetworkLogSink};
use crate::providers::common::{
    check_remote_health_with_headers, extract_error_detail, label_criterion_description,
    parse_multi_decision_response, parse_native_jev_response, read_optional_secret,
    serialize_multi_questions,
};

pub const DEFAULT_GEMINI_DECISIONS_PATH: &str = "/v1beta/decisions";
pub const DEFAULT_GEMINI_MODELS_PATH: &str = "/v1beta/models";
pub const DEFAULT_GEMINI_KEYCHAIN_ITEM: &str = "hearth.gemini";
/// Default maximum emails packed into a single shared-rubric inverted batch call on Gemini Decision.
pub const DEFAULT_GEMINI_MAX_BATCH_EMAILS: usize = 30;

/// Google Gemini Decisions API classifier (`kind = "gemini_decision"`, e.g. `gemini-decision-2`).
///
/// Authenticates via `x-goog-api-key` read exclusively from `SecretStore`.
pub struct GeminiDecisionProvider {
    id: String,
    base_url: String,
    model: String,
    keychain_item: Option<String>,
    leaves_device: bool,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: Client,
}

impl GeminiDecisionProvider {
    pub(crate) fn with_client(
        id: impl Into<String>,
        base_url: Option<String>,
        model: Option<String>,
        keychain_item: Option<String>,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        client: Client,
    ) -> Result<Self> {
        let base_url = base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_GEMINI_BASE_URL)
            .to_string();
        let badge = privacy_badge_for_url(&base_url)?;
        let model = model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_GEMINI_DECISION_MODEL)
            .to_string();
        let keychain_item = keychain_item
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| Some(DEFAULT_GEMINI_KEYCHAIN_ITEM.to_string()));
        Ok(Self {
            id: id.into(),
            base_url,
            model,
            keychain_item,
            leaves_device: badge.leaves_device,
            secret_store,
            network_log,
            client,
        })
    }
}

#[async_trait]
impl DecisionProvider for GeminiDecisionProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse> {
        let api_key = read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            true,
            &self.id,
        )?
        .ok_or_else(|| HearthError::SecretStore("missing Gemini API key".to_string()))?;

        let url = join_endpoint_url(&self.base_url, DEFAULT_GEMINI_DECISIONS_PATH)?;
        let mut criteria: BTreeMap<&str, Value> = BTreeMap::new();
        for label in &req.labels {
            criteria.insert(
                label.as_str(),
                Value::String(label_criterion_description(label, req.context.as_ref())),
            );
        }
        let payload = json!({
            "model": self.model,
            "input": req.input_text,
            "questions": {
                "category": {
                    "type": "choice",
                    "instructions": req.question,
                    "criteria": criteria,
                }
            }
        });
        let body = serde_json::to_vec(&payload)
            .map_err(|e| HearthError::Serialization(format!("failed to encode request: {e}")))?;

        let resp = execute_logged_request_with_headers(
            &self.client,
            &self.network_log,
            &self.id,
            reqwest::Method::POST,
            &url,
            None,
            &[("x-goog-api-key", api_key.as_str())],
            Some(body),
        )
        .await?;

        if !(200..300).contains(&resp.status) {
            let detail = extract_error_detail(&resp.body);
            let message = match detail {
                Some(msg) => format!("Gemini Decisions API returned HTTP {}: {msg}", resp.status),
                None => format!("Gemini Decisions API returned HTTP {}", resp.status),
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
        let api_key = match read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            true,
            &self.id,
        ) {
            Ok(Some(key)) => key,
            Ok(None) => {
                return Ok(ProviderHealth {
                    provider_id: self.id.clone(),
                    status: HealthStatus::Unavailable,
                    latency_ms: Some(0),
                    message: Some("missing Gemini API key".to_string()),
                    checked_at: Utc::now(),
                });
            }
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

        check_remote_health_with_headers(
            &self.client,
            &self.network_log,
            &self.id,
            &self.base_url,
            DEFAULT_GEMINI_MODELS_PATH,
            None,
            &[("x-goog-api-key", api_key.as_str())],
        )
        .await
    }

    fn leaves_device(&self) -> bool {
        self.leaves_device
    }

    fn supports_multi_question(&self) -> bool {
        true
    }

    fn supports_score_questions(&self) -> bool {
        true
    }

    fn supports_multimodal(&self) -> bool {
        true
    }

    fn max_batch_emails(&self) -> usize {
        DEFAULT_GEMINI_MAX_BATCH_EMAILS
    }

    async fn decide_multi(&self, req: MultiDecisionRequest) -> Result<MultiDecisionResponse> {
        let api_key = read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            true,
            &self.id,
        )?
        .ok_or_else(|| HearthError::SecretStore("missing Gemini API key".to_string()))?;

        let url = join_endpoint_url(&self.base_url, DEFAULT_GEMINI_DECISIONS_PATH)?;
        let questions = serialize_multi_questions(&req.questions, true);

        let input_value = if req.attachments.is_empty() {
            Value::String(req.input_text.clone())
        } else {
            let mut parts = Vec::with_capacity(req.attachments.len() + 1);
            parts.push(json!({ "type": "text", "text": req.input_text }));
            for att in &req.attachments {
                let kind = if att.mime_type.to_ascii_lowercase().starts_with("image/") {
                    "image"
                } else {
                    "document"
                };
                parts.push(json!({
                    "type": kind,
                    "mime_type": att.mime_type,
                    "data": att.data_base64,
                }));
            }
            Value::Array(parts)
        };

        let payload = json!({
            "model": self.model,
            "input": input_value,
            "questions": questions,
        });
        let body = serde_json::to_vec(&payload)
            .map_err(|e| HearthError::Serialization(format!("failed to encode request: {e}")))?;

        let resp = execute_logged_request_with_headers(
            &self.client,
            &self.network_log,
            &self.id,
            reqwest::Method::POST,
            &url,
            None,
            &[("x-goog-api-key", api_key.as_str())],
            Some(body),
        )
        .await?;

        if !(200..300).contains(&resp.status) {
            let detail = extract_error_detail(&resp.body);
            let message = match detail {
                Some(msg) => format!("Gemini Decisions API returned HTTP {}: {msg}", resp.status),
                None => format!("Gemini Decisions API returned HTTP {}", resp.status),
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
