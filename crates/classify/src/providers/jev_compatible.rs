use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HealthStatus, HearthError, ProviderHealth,
    Result, SecretStore,
};
use reqwest::Client;
use serde_json::{json, Value};

use crate::http::{execute_logged_request, join_endpoint_url};
use crate::network_log::{privacy_badge_for_url, NetworkLogSink};
use crate::providers::common::{
    check_remote_health, format_label_definitions, parse_jev_value, read_optional_secret,
    RemoteDecisionPayload,
};

pub const DEFAULT_JEV_COMPATIBLE_PATH: &str = "/v1/systemone";
pub const DEFAULT_JEV_COMPATIBLE_HEALTH_PATH: &str = "/health";
pub const DEFAULT_JEV_COMPATIBLE_MODEL: &str = "clef-flash";

/// OpenAI / llama.cpp (`/v1/systemone`) / Ollama compatible classifier provider (`kind = "jev_compatible"`).
///
/// Computes `leaves_device()` strictly from `base_url` via `privacy_badge_for_url`.
pub struct JevCompatibleProvider {
    id: String,
    base_url: String,
    decide_path: String,
    health_path: String,
    model: String,
    keychain_item: Option<String>,
    leaves_device: bool,
    is_cloud: bool,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: Client,
}

impl JevCompatibleProvider {
    pub fn new(
        id: impl Into<String>,
        base_url: impl Into<String>,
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
        base_url: impl Into<String>,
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
        base_url: impl Into<String>,
        model: Option<String>,
        keychain_item: Option<String>,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        client: Client,
    ) -> Result<Self> {
        let base_url = base_url.into();
        let badge = privacy_badge_for_url(&base_url)?;
        Ok(Self {
            id: id.into(),
            base_url,
            decide_path: DEFAULT_JEV_COMPATIBLE_PATH.to_string(),
            health_path: DEFAULT_JEV_COMPATIBLE_HEALTH_PATH.to_string(),
            model: model.unwrap_or_else(|| DEFAULT_JEV_COMPATIBLE_MODEL.to_string()),
            keychain_item: keychain_item
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            leaves_device: badge.leaves_device,
            is_cloud: badge.is_cloud,
            secret_store,
            network_log,
            client,
        })
    }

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

    fn encode_request_body(&self, endpoint_path: &str, req: &DecisionRequest) -> Result<Vec<u8>> {
        if endpoint_path.ends_with("/chat/completions") || endpoint_path.ends_with("/api/chat") {
            let definitions = format_label_definitions(&req.labels, req.context.as_ref());
            let allows_spam = req
                .labels
                .iter()
                .any(|l| l.trim().eq_ignore_ascii_case("spam"));
            let system_prompt = if allows_spam {
                "You are an email classifier. Classify into one of the exact allowed labels, using 'spam' only for unsolicited bulk junk, phishing, scams, spoofed senders, or unwanted cold spam (never for legitimate receipts, updates, or promotions). Respond only with JSON {\"label\": string, \"confidence\": number}."
            } else {
                "You are an email classifier. Choose strictly one of the exact allowed labels based on the provided definitions. Respond only with JSON {\"label\": string, \"confidence\": number}."
            };
            let prompt = format!(
                "Question: {}\nAllowed labels: {}\nCategory definitions:\n{}\nReturn JSON with \"label\" (exact allowed label slug) and \"confidence\" (0.0 to 1.0).\n\n{}",
                req.question,
                req.labels.join(", "),
                definitions,
                req.input_text
            );
            let body = json!({
                "model": self.model,
                "stream": false,
                "messages": [
                    {
                        "role": "system",
                        "content": system_prompt
                    },
                    {
                        "role": "user",
                        "content": prompt
                    }
                ]
            });
            serde_json::to_vec(&body)
                .map_err(|e| HearthError::Serialization(format!("failed to encode chat request: {e}")))
        } else if endpoint_path.ends_with("/api/generate") {
            let definitions = format_label_definitions(&req.labels, req.context.as_ref());
            let prompt = format!(
                "Question: {}\nAllowed labels: {}\nCategory definitions:\n{}\nRespond with JSON {{\"label\": string, \"confidence\": number}}.\n\n{}",
                req.question,
                req.labels.join(", "),
                definitions,
                req.input_text
            );
            let body = json!({
                "model": self.model,
                "prompt": prompt,
                "stream": false
            });
            serde_json::to_vec(&body).map_err(|e| {
                HearthError::Serialization(format!("failed to encode generate request: {e}"))
            })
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
                .map_err(|e| HearthError::Serialization(format!("failed to encode request: {e}")))
        }
    }

    fn parse_compatible_response(
        &self,
        req: &DecisionRequest,
        body: &[u8],
        measured_latency_ms: u64,
    ) -> Result<DecisionResponse> {
        let val: Value = serde_json::from_slice(body).map_err(|e| {
            HearthError::Serialization(format!("failed to decode JSON response: {e}"))
        })?;

        let response_model = val
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or(&self.model)
            .to_string();

        // 1. Native Jev JSON (or `result`/`decision`/`data` envelope).
        if val.get("label").is_some()
            || val.get("scores").is_some()
            || val.get("result").is_some()
            || val.get("decision").is_some()
            || val.get("data").is_some()
        {
            return parse_jev_value(
                &self.id,
                &response_model,
                self.leaves_device,
                req,
                &val,
                measured_latency_ms,
            );
        }

        // 2. OpenAI chat completions / completions wrapper: `choices[0].message.content` or `choices[0].text`.
        if let Some(choice0) = val.get("choices").and_then(|c| c.as_array()).and_then(|a| a.first())
        {
            if let Some(content) = choice0
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .or_else(|| choice0.get("text").and_then(|t| t.as_str()))
            {
                return self.parse_wrapped_text_output(
                    &response_model,
                    req,
                    content,
                    measured_latency_ms,
                );
            }
        }

        // 3. Ollama `/api/chat`: `message.content`.
        if let Some(content) = val
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_str())
        {
            return self.parse_wrapped_text_output(
                &response_model,
                req,
                content,
                measured_latency_ms,
            );
        }

        // 4. Ollama `/api/generate` (`response`) or llama.cpp `/completion` (`content`).
        if let Some(text) = val
            .get("response")
            .and_then(|v| v.as_str())
            .or_else(|| val.get("content").and_then(|v| v.as_str()))
        {
            return self.parse_wrapped_text_output(
                &response_model,
                req,
                text,
                measured_latency_ms,
            );
        }

        Err(HearthError::Serialization(
            "unrecognized jev_compatible response shape".to_string(),
        ))
    }

    fn parse_wrapped_text_output(
        &self,
        model: &str,
        req: &DecisionRequest,
        raw_text: &str,
        measured_latency_ms: u64,
    ) -> Result<DecisionResponse> {
        let trimmed = strip_markdown_fence(raw_text.trim());

        if let Ok(inner_val) = serde_json::from_str::<Value>(trimmed) {
            if inner_val.is_object() {
                return parse_jev_value(
                    &self.id,
                    model,
                    self.leaves_device,
                    req,
                    &inner_val,
                    measured_latency_ms,
                );
            }
        }

        // Fallback: bare label text matching one of the requested labels.
        let lowered = trimmed.to_ascii_lowercase();
        if let Some(matched) = req
            .labels
            .iter()
            .find(|l| l.to_ascii_lowercase() == lowered)
        {
            return Ok(DecisionResponse {
                request_id: req.request_id.clone(),
                provider_id: self.id.clone(),
                model: model.to_string(),
                label: Some(matched.clone()),
                confidence: 1.0,
                scores: Vec::new(),
                raw_score: None,
                latency_ms: measured_latency_ms,
                leaves_device: self.leaves_device,
            });
        }

        Err(HearthError::Serialization(
            "wrapped model response did not contain valid decision JSON or a known label"
                .to_string(),
        ))
    }
}

fn strip_markdown_fence(s: &str) -> &str {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        let rest = rest.trim_start_matches(['\r', '\n', ' ']);
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim();
        }
    }
    trimmed
}

#[async_trait]
impl DecisionProvider for JevCompatibleProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse> {
        let token = read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            self.is_cloud,
            &self.id,
        )?;

        let url = join_endpoint_url(&self.base_url, &self.decide_path)?;
        let body = self.encode_request_body(url.path(), &req)?;

        let resp = execute_logged_request(
            &self.client,
            &self.network_log,
            &self.id,
            reqwest::Method::POST,
            &url,
            token.as_deref(),
            Some(body),
        )
        .await?;

        if !(200..300).contains(&resp.status) {
            return Err(HearthError::Provider {
                provider: self.id.clone(),
                message: format!("compatible endpoint returned HTTP {}", resp.status),
            });
        }

        self.parse_compatible_response(&req, &resp.body, resp.duration_ms)
    }

    async fn health(&self) -> Result<ProviderHealth> {
        let token = match read_optional_secret(
            self.secret_store.as_ref(),
            self.keychain_item.as_deref(),
            self.is_cloud,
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
}
