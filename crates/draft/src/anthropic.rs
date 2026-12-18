use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    classify_endpoint_privacy, DraftProfile, DraftProfileKind, DraftProvider, DraftRequest,
    DraftResponse, DraftSuggestionKind, HealthStatus, HearthError, PrivacyBadge, ProviderHealth,
    Result, SecretStore, DEFAULT_ANTHROPIC_BASE_URL,
};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::network_log::{build_draft_network_log_entry, NetworkLogSink};
use crate::provider::{
    clean_raw_draft_text, extract_safe_openai_error_detail, normalize_base_url,
    summarize_reqwest_error, OpenAiCompatibleDraftProvider,
};

pub const ANTHROPIC_API_VERSION: &str = "2023-06-01";
const DEFAULT_ANTHROPIC_MODEL: &str = "claude-sonnet-4-20250514";

#[derive(Debug, Serialize)]
struct AnthropicMessage<'a> {
    role: &'a str,
    content: &'a str,
}

#[derive(Debug, Serialize)]
struct AnthropicMessagesRequest<'a> {
    model: &'a str,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<&'a str>,
    messages: Vec<AnthropicMessage<'a>>,
    temperature: f32,
}

#[derive(Debug, Deserialize)]
struct AnthropicMessagesResponse {
    #[serde(default)]
    content: Vec<AnthropicContentBlock>,
}

#[derive(Debug, Deserialize)]
struct AnthropicContentBlock {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    text: Option<String>,
}

/// Anthropic Claude Messages API drafting provider (`POST /v1/messages`, `GET /v1/models`).
///
/// HARD RULE #1: Produces review-only draft text; has zero email send capability.
/// HARD RULE #2: Reads `x-api-key` exclusively from `SecretStore`.
pub struct AnthropicDraftProvider {
    provider_id: String,
    base_url: String,
    model: String,
    keychain_item: Option<String>,
    privacy_badge: PrivacyBadge,
    secrets: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: reqwest::Client,
}

impl AnthropicDraftProvider {
    pub fn from_profile_with_http_builder(
        provider_id: impl Into<String>,
        profile: &DraftProfile,
        timeout_ms: u64,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        builder: reqwest::ClientBuilder,
    ) -> Result<Self> {
        let provider_id = provider_id.into();
        if profile.kind != DraftProfileKind::Anthropic {
            return Err(HearthError::Config(format!(
                "drafting profile '{provider_id}' is not anthropic"
            )));
        }
        let raw_base = profile
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_ANTHROPIC_BASE_URL);
        let normalized_base = normalize_base_url(raw_base)?;
        let privacy_badge = classify_endpoint_privacy(&normalized_base)?;
        let model = profile
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_ANTHROPIC_MODEL)
            .to_string();
        let timeout = Duration::from_millis(timeout_ms.max(1));
        let client = hearth_core::ai_http::build_client(builder.timeout(timeout)).map_err(|e| {
            HearthError::Provider {
                provider: provider_id.clone(),
                message: format!("failed to build HTTP client: {e}"),
            }
        })?;
        Ok(Self {
            provider_id,
            base_url: normalized_base,
            model,
            keychain_item: profile
                .keychain_item
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            privacy_badge,
            secrets,
            network_log,
            client,
        })
    }

    pub fn privacy_badge(&self) -> &PrivacyBadge {
        &self.privacy_badge
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    fn resolve_api_key(&self) -> Result<String> {
        let Some(item_key) = self.keychain_item.as_deref() else {
            return Err(HearthError::SecretStore(format!(
                "cloud drafting profile '{}' (host '{}') requires an API key before any mail text can leave this device",
                self.provider_id, self.privacy_badge.host
            )));
        };
        match self.secrets.get_secret(item_key)? {
            Some(val) if !val.trim().is_empty() => Ok(val),
            _ => Err(HearthError::SecretStore(format!(
                "missing API key in SecretStore for keychain_item '{item_key}'"
            ))),
        }
    }

    fn endpoint_url_and_path(&self, suffix: &str) -> Result<(String, String)> {
        let base = self.base_url.trim_end_matches('/');
        let rel = suffix.trim_start_matches('/');
        let full = if base.ends_with("/v1") && rel.starts_with("v1/") {
            format!("{base}/{}", &rel[3..])
        } else {
            format!("{base}/{rel}")
        };
        let parsed = Url::parse(&full).map_err(|e| {
            HearthError::InvalidUrl(format!("invalid Anthropic endpoint '{full}': {e}"))
        })?;
        Ok((full, parsed.path().to_string()))
    }

    pub async fn complete_chat(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> Result<(String, u64)> {
        self.send_messages(
            Some(system_prompt),
            user_prompt,
            max_tokens,
            0.2,
            DraftSuggestionKind::Manual,
            "",
        )
        .await
    }

    async fn send_messages(
        &self,
        system: Option<&str>,
        user_prompt: &str,
        max_tokens: u32,
        temperature: f32,
        kind: DraftSuggestionKind,
        typed_prefix: &str,
    ) -> Result<(String, u64)> {
        let api_key = self.resolve_api_key()?;
        let (url, path) = self.endpoint_url_and_path("v1/messages")?;
        let payload = AnthropicMessagesRequest {
            model: &self.model,
            max_tokens,
            system: system.filter(|s| !s.trim().is_empty()),
            messages: vec![AnthropicMessage {
                role: "user",
                content: user_prompt,
            }],
            temperature,
        };
        let body_bytes = serde_json::to_vec(&payload).map_err(|e| {
            HearthError::Serialization(format!("failed to serialize Anthropic request: {e}"))
        })?;
        let bytes_sent = body_bytes.len() as u64;

        let start = Instant::now();
        let response = match self
            .client
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header("x-api-key", api_key)
            .header("anthropic-version", ANTHROPIC_API_VERSION)
            .body(body_bytes)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                let summary = summarize_reqwest_error(&err);
                self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "POST",
                    &self.privacy_badge.host,
                    &path,
                    None,
                    bytes_sent,
                    0,
                    start.elapsed().as_millis() as u64,
                    true,
                    Some(summary.clone()),
                ))?;
                return Err(HearthError::Provider {
                    provider: self.provider_id.clone(),
                    message: summary,
                });
            }
        };

        let status = response.status();
        if let Some(message) = hearth_core::ai_http::redirect_error(status) {
            self.network_log.record(build_draft_network_log_entry(
                &self.provider_id,
                "POST",
                &self.privacy_badge.host,
                &path,
                Some(status.as_u16()),
                bytes_sent,
                0,
                start.elapsed().as_millis() as u64,
                true,
                Some(message.clone()),
            ))?;
            return Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message,
            });
        }

        let resp_bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(err) => {
                let duration_ms = start.elapsed().as_millis() as u64;
                let summary = summarize_reqwest_error(&err);
                self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "POST",
                    &self.privacy_badge.host,
                    &path,
                    Some(status.as_u16()),
                    bytes_sent,
                    0,
                    duration_ms,
                    true,
                    Some(summary.clone()),
                ))?;
                return Err(HearthError::Provider {
                    provider: self.provider_id.clone(),
                    message: summary,
                });
            }
        };
        let duration_ms = start.elapsed().as_millis() as u64;
        let bytes_received = resp_bytes.len() as u64;

        if !status.is_success() {
            let log_msg = format!("HTTP {}", status.as_u16());
            let detail = extract_safe_openai_error_detail(&resp_bytes);
            let msg = match detail {
                Some(reason) => format!("HTTP {} from Anthropic: {reason}", status.as_u16()),
                None => format!("HTTP {} from Anthropic", status.as_u16()),
            };
            self.network_log.record(build_draft_network_log_entry(
                &self.provider_id,
                "POST",
                &self.privacy_badge.host,
                &path,
                Some(status.as_u16()),
                bytes_sent,
                bytes_received,
                duration_ms,
                true,
                Some(log_msg),
            ))?;
            return Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: msg,
            });
        }

        let parsed: AnthropicMessagesResponse = match serde_json::from_slice(&resp_bytes) {
            Ok(p) => p,
            Err(e) => {
                let err_msg = format!("invalid Anthropic response JSON: {e}");
                self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "POST",
                    &self.privacy_badge.host,
                    &path,
                    Some(status.as_u16()),
                    bytes_sent,
                    bytes_received,
                    duration_ms,
                    true,
                    Some(err_msg.clone()),
                ))?;
                return Err(HearthError::Provider {
                    provider: self.provider_id.clone(),
                    message: err_msg,
                });
            }
        };
        let raw_text = parsed
            .content
            .iter()
            .filter(|b| b.kind == "text")
            .filter_map(|b| b.text.as_deref())
            .collect::<Vec<_>>()
            .join("");

        let Some(body_text) = clean_raw_draft_text(
            &raw_text,
            kind,
            typed_prefix,
            kind == DraftSuggestionKind::ContinuationGhost,
        ) else {
            let err_msg = "Anthropic response contained no text".to_string();
            self.network_log.record(build_draft_network_log_entry(
                &self.provider_id,
                "POST",
                &self.privacy_badge.host,
                &path,
                Some(status.as_u16()),
                bytes_sent,
                bytes_received,
                duration_ms,
                true,
                Some(err_msg.clone()),
            ))?;
            return Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: err_msg,
            });
        };

        self.network_log.record(build_draft_network_log_entry(
            &self.provider_id,
            "POST",
            &self.privacy_badge.host,
            &path,
            Some(status.as_u16()),
            bytes_sent,
            bytes_received,
            duration_ms,
            true,
            None,
        ))?;

        Ok((body_text, duration_ms))
    }
}

#[async_trait]
impl DraftProvider for AnthropicDraftProvider {
    fn id(&self) -> &str {
        &self.provider_id
    }

    async fn draft(&self, req: DraftRequest) -> Result<DraftResponse> {
        let effective_kind = OpenAiCompatibleDraftProvider::effective_suggestion_kind(&req);
        let max_tokens = OpenAiCompatibleDraftProvider::max_tokens_for_request(&req);
        let messages = OpenAiCompatibleDraftProvider::build_chat_messages(&req);
        let system = messages
            .iter()
            .find(|m| m.role == "system")
            .map(|m| m.content.as_str());
        let user_prompt = messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| m.content.as_str())
            .unwrap_or("");
        let typed_prefix = req.typed_prefix.as_deref().unwrap_or("");
        let (body_text, latency_ms) = self
            .send_messages(system, user_prompt, max_tokens, 0.4, effective_kind, typed_prefix)
            .await?;

        Ok(DraftResponse {
            request_id: req.request_id,
            provider_id: self.provider_id.clone(),
            model: self.model.clone(),
            subject_suggestion: None,
            body_text,
            latency_ms,
            leaves_device: self.leaves_device(),
        })
    }

    async fn health(&self) -> Result<ProviderHealth> {
        let api_key = match self.resolve_api_key() {
            Ok(k) => k,
            Err(err) => {
                return Ok(ProviderHealth {
                    provider_id: self.provider_id.clone(),
                    status: HealthStatus::Unavailable,
                    latency_ms: Some(0),
                    message: Some(err.to_string()),
                    checked_at: Utc::now(),
                });
            }
        };
        let (url, path) = self.endpoint_url_and_path("v1/models")?;
        let start = Instant::now();
        let resp = self
            .client
            .get(&url)
            .header("x-api-key", api_key)
            .header("anthropic-version", ANTHROPIC_API_VERSION)
            .send()
            .await;
        let duration_ms = start.elapsed().as_millis() as u64;
        match resp {
            Ok(r) if r.status().is_success() => {
                let code = r.status().as_u16();
                let bytes = r.bytes().await.map(|b| b.len() as u64).unwrap_or(0);
                let _ = self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "GET",
                    &self.privacy_badge.host,
                    &path,
                    Some(code),
                    0,
                    bytes,
                    duration_ms,
                    true,
                    None,
                ));
                Ok(ProviderHealth {
                    provider_id: self.provider_id.clone(),
                    status: HealthStatus::Healthy,
                    latency_ms: Some(duration_ms),
                    message: Some(format!("HTTP {code} OK")),
                    checked_at: Utc::now(),
                })
            }
            Ok(r) => {
                let status = r.status();
                let code = status.as_u16();
                if let Some(redirect_msg) = hearth_core::ai_http::redirect_error(status) {
                    let _ = self.network_log.record(build_draft_network_log_entry(
                        &self.provider_id,
                        "GET",
                        &self.privacy_badge.host,
                        &path,
                        Some(code),
                        0,
                        0,
                        duration_ms,
                        true,
                        Some(redirect_msg.clone()),
                    ));
                    return Ok(ProviderHealth {
                        provider_id: self.provider_id.clone(),
                        status: HealthStatus::Unavailable,
                        latency_ms: Some(duration_ms),
                        message: Some(redirect_msg),
                        checked_at: Utc::now(),
                    });
                }
                let body = r.bytes().await.unwrap_or_default();
                let log_msg = format!("HTTP {code}");
                let detail = extract_safe_openai_error_detail(&body);
                let msg = match detail {
                    Some(d) => format!("HTTP {code}: {d}"),
                    None => log_msg.clone(),
                };
                let _ = self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "GET",
                    &self.privacy_badge.host,
                    &path,
                    Some(code),
                    0,
                    body.len() as u64,
                    duration_ms,
                    true,
                    Some(log_msg),
                ));
                Ok(ProviderHealth {
                    provider_id: self.provider_id.clone(),
                    status: if matches!(code, 401 | 403 | 429) {
                        HealthStatus::Degraded
                    } else {
                        HealthStatus::Unavailable
                    },
                    latency_ms: Some(duration_ms),
                    message: Some(msg),
                    checked_at: Utc::now(),
                })
            }
            Err(err) => {
                let msg = summarize_reqwest_error(&err);
                let _ = self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "GET",
                    &self.privacy_badge.host,
                    &path,
                    None,
                    0,
                    0,
                    duration_ms,
                    true,
                    Some(msg.clone()),
                ));
                Ok(ProviderHealth {
                    provider_id: self.provider_id.clone(),
                    status: HealthStatus::Unavailable,
                    latency_ms: None,
                    message: Some(msg),
                    checked_at: Utc::now(),
                })
            }
        }
    }

    fn leaves_device(&self) -> bool {
        self.privacy_badge.leaves_device
    }
}
