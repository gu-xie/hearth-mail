use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HealthStatus, HearthError, LabelScore,
    ProviderHealth, Result, SecretStore, DEFAULT_OPENAI_BASE_URL, DEFAULT_OPENAI_DECISION_MODEL,
};
use reqwest::Client;
use serde_json::{json, Value};

use crate::http::{execute_logged_request, join_endpoint_url};
use crate::network_log::{privacy_badge_for_url, NetworkLogSink};
use crate::providers::common::{
    check_remote_health, extract_error_detail, label_criterion_description, read_optional_secret,
};

pub const DEFAULT_OPENAI_DECISIONS_PATH: &str = "/v1/decisions";
pub const DEFAULT_OPENAI_MODELS_PATH: &str = "/v1/models";
pub const DEFAULT_OPENAI_KEYCHAIN_ITEM: &str = "hearth.openai";

/// OpenAI Decisions API classifier (`kind = "openai_decision"`, e.g. `gpt-6-luna`).
///
/// Authenticates via Bearer token read exclusively from `SecretStore`.
pub struct OpenAiDecisionProvider {
    id: String,
    base_url: String,
    model: String,
    keychain_item: Option<String>,
    leaves_device: bool,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: Client,
}

impl OpenAiDecisionProvider {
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
            .unwrap_or(DEFAULT_OPENAI_BASE_URL)
            .to_string();
        let badge = privacy_badge_for_url(&base_url)?;
        let model = model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_OPENAI_DECISION_MODEL)
            .to_string();
        let keychain_item = keychain_item
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| Some(DEFAULT_OPENAI_KEYCHAIN_ITEM.to_string()));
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

fn parse_openai_probabilities(val: Option<&Value>) -> Vec<LabelScore> {
    let mut scores = Vec::new();
    match val {
        Some(Value::Object(map)) => {
            for (label, p) in map {
                if let Some(prob) = p.as_f64() {
                    scores.push(LabelScore {
                        label: label.clone(),
                        probability: prob.clamp(0.0, 1.0),
                    });
                }
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                let label = item
                    .get("value")
                    .or_else(|| item.get("label"))
                    .or_else(|| item.get("choice"))
                    .and_then(Value::as_str);
                let prob = item.get("probability").and_then(Value::as_f64);
                if let (Some(label), Some(prob)) = (label, prob) {
                    scores.push(LabelScore {
                        label: label.to_string(),
                        probability: prob.clamp(0.0, 1.0),
                    });
                }
            }
        }
        _ => {}
    }
    scores.sort_by(|a, b| b.probability.total_cmp(&a.probability));
    scores
}

fn parse_openai_decision_response(
    provider_id: &str,
    default_model: &str,
    leaves_device: bool,
    req: &DecisionRequest,
    body: &[u8],
    latency_ms: u64,
) -> Result<DecisionResponse> {
    let val: Value = serde_json::from_slice(body).map_err(|e| {
        HearthError::Serialization(format!("failed to decode OpenAI decision response: {e}"))
    })?;
    let model = val
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(default_model)
        .to_string();

    let answer = match val.get("answers") {
        Some(Value::Array(arr)) => arr
            .iter()
            .find(|item| item.get("name").and_then(Value::as_str) == Some("category"))
            .or_else(|| arr.first()),
        Some(Value::Object(map)) => map.get("category").or_else(|| map.values().next()),
        _ => None,
    }
    .ok_or_else(|| {
        HearthError::Serialization("OpenAI decision response missing 'answers'".to_string())
    })?;

    let scores = parse_openai_probabilities(
        answer.get("probabilities").or_else(|| answer.get("scores")),
    );
    let mut label = answer
        .get("choice")
        .or_else(|| answer.get("value"))
        .or_else(|| answer.get("label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let mut confidence = answer.get("confidence").and_then(Value::as_f64);

    if label.is_none() {
        if let Some(best) = scores.first() {
            label = Some(best.label.clone());
            confidence.get_or_insert(best.probability);
        }
    }
    let confidence = confidence
        .or_else(|| {
            label.as_deref().and_then(|chosen| {
                scores
                    .iter()
                    .find(|s| s.label == chosen)
                    .map(|s| s.probability)
            })
        })
        .unwrap_or(0.0)
        .clamp(0.0, 1.0);

    Ok(DecisionResponse {
        request_id: req.request_id.clone(),
        provider_id: provider_id.to_string(),
        model,
        label,
        confidence,
        scores,
        raw_score: None,
        latency_ms,
        leaves_device,
    })
}

#[async_trait]
impl DecisionProvider for OpenAiDecisionProvider {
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
        .ok_or_else(|| HearthError::SecretStore("missing OpenAI API key".to_string()))?;

        let url = join_endpoint_url(&self.base_url, DEFAULT_OPENAI_DECISIONS_PATH)?;
        let choices: Vec<Value> = req
            .labels
            .iter()
            .map(|label| {
                json!({
                    "value": label,
                    "description": label_criterion_description(label, req.context.as_ref()),
                })
            })
            .collect();
        let payload = json!({
            "model": self.model,
            "input": req.input_text,
            "questions": [
                {
                    "name": "category",
                    "type": "choice",
                    "instructions": req.question,
                    "choices": choices,
                }
            ]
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
                Some(msg) => format!("OpenAI Decisions API returned HTTP {}: {msg}", resp.status),
                None => format!("OpenAI Decisions API returned HTTP {}", resp.status),
            };
            return Err(HearthError::Provider {
                provider: self.id.clone(),
                message,
            });
        }

        parse_openai_decision_response(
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
            DEFAULT_OPENAI_MODELS_PATH,
            token.as_deref(),
        )
        .await
    }

    fn leaves_device(&self) -> bool {
        self.leaves_device
    }
}
