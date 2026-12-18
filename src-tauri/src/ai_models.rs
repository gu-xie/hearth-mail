//! User-initiated AI provider connectivity validation and model-list fetching.
//!
//! Security & privacy invariants:
//! - Respects `privacy.local_only_mode` for any external host.
//! - Uses `hearth_core::ai_http::build_client` (no HTTP redirects).
//! - Never logs or echoes API keys; accepts an optional unsaved key or reads from `SecretStore`.
//! - Records every request in `network_log` with `purpose = classify | draft` and `user_approved = true`.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use chrono::Utc;
use hearth_core::{
    classifier_profile_effective_url, classify_endpoint_privacy, draft_profile_effective_url,
    AppConfig, ClassifierProfileKind, NetworkLogEntry, NetworkLogPurpose,
    DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_DECISION_MODEL,
    DEFAULT_OPENAI_API_V1_BASE_URL, DEFAULT_OPENAI_BASE_URL, DEFAULT_OPENAI_DECISION_MODEL,
};
use hearth_core::config::DEFAULT_JEV_BASE_URL;
use hearth_draft::ANTHROPIC_API_VERSION;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use url::Url;
use uuid::Uuid;

use crate::commands::{HearthEventSink, TauriEventSink};
use crate::events::NetworkLoggedEvent;
use crate::state::AppState;

const FETCH_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ERROR_DETAIL_CHARS: usize = 240;

#[derive(Clone, Deserialize)]
pub struct FetchAiProviderModelsRequest {
    pub role: String,
    pub kind: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub keychain_item: Option<String>,
    /// Optional unsaved API key passed directly from the Settings form during validation.
    /// Never persisted or logged.
    #[serde(default)]
    pub api_key: Option<String>,
}

impl std::fmt::Debug for FetchAiProviderModelsRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FetchAiProviderModelsRequest")
            .field("role", &self.role)
            .field("kind", &self.kind)
            .field("base_url", &self.base_url)
            .field("keychain_item", &self.keychain_item)
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

fn is_disallowed_stored_secret_key(item_key: &str) -> bool {
    if crate::state::is_protected_internal_secret_key(item_key) {
        return true;
    }
    let lower = item_key.trim().to_ascii_lowercase();
    lower.starts_with("hearth.gmail.")
        || lower.starts_with("hearth.imap.")
        || lower.starts_with("hearth.caldav.")
        || lower.starts_with("gmail_token:")
}

fn stored_keychain_item_matches_host(cfg: &AppConfig, item_key: &str, target_host: &str) -> bool {
    let normalized_host = target_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    for profile in cfg.classifier.profiles.values() {
        let profile_item = profile
            .keychain_item
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(match profile.kind {
                ClassifierProfileKind::Jev => Some("hearth.jev"),
                ClassifierProfileKind::GeminiDecision => Some("hearth.gemini"),
                ClassifierProfileKind::OpenaiDecision => Some("hearth.openai"),
                _ => None,
            });
        if profile_item == Some(item_key) {
            if let Ok(Some(eff_url)) = classifier_profile_effective_url(profile) {
                if let Ok(parsed) = Url::parse(&eff_url) {
                    if let Some(h) = parsed.host_str() {
                        if h.trim_start_matches('[')
                            .trim_end_matches(']')
                            .eq_ignore_ascii_case(&normalized_host)
                        {
                            return true;
                        }
                    }
                }
            }
        }
    }
    for profile in cfg.drafting.profiles.values() {
        let profile_item = profile
            .keychain_item
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if profile_item == Some(item_key) {
            if let Ok(Some(eff_url)) = draft_profile_effective_url(profile) {
                if let Ok(parsed) = Url::parse(&eff_url) {
                    if let Some(h) = parsed.host_str() {
                        if h.trim_start_matches('[')
                            .trim_end_matches(']')
                            .eq_ignore_ascii_case(&normalized_host)
                        {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchAiProviderModelsResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub latency_ms: Option<u64>,
    pub message: String,
}

#[derive(Clone, Copy)]
enum AuthStyle {
    Bearer,
    GoogleApiKey,
    Anthropic,
}

#[derive(Clone, Copy)]
enum ModelsResponseStyle {
    OpenAiData,
    GoogleModels,
}

fn resolve_models_endpoint(
    kind: &str,
    base_url: Option<&str>,
) -> Result<(String, AuthStyle, ModelsResponseStyle), String> {
    let trimmed = base_url.map(str::trim).filter(|s| !s.is_empty());
    match kind {
        "anthropic" => {
            let base = trimmed.unwrap_or(DEFAULT_ANTHROPIC_BASE_URL).trim_end_matches('/');
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((url, AuthStyle::Anthropic, ModelsResponseStyle::OpenAiData))
        }
        "gemini" | "gemini_decision" => {
            let base = trimmed.unwrap_or(DEFAULT_GEMINI_BASE_URL).trim_end_matches('/');
            // If the caller supplied the OpenAI-compat Gemini URL (`/v1beta/openai`), normalize
            // back to the native `/v1beta/models` endpoint so `x-goog-api-key` works uniformly.
            let root = base.strip_suffix("/openai").unwrap_or(base);
            let url = if root.ends_with("/v1beta") {
                format!("{root}/models")
            } else {
                format!("{root}/v1beta/models")
            };
            Ok((url, AuthStyle::GoogleApiKey, ModelsResponseStyle::GoogleModels))
        }
        "openai" => {
            let base = trimmed
                .unwrap_or(DEFAULT_OPENAI_API_V1_BASE_URL)
                .trim_end_matches('/');
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((url, AuthStyle::Bearer, ModelsResponseStyle::OpenAiData))
        }
        "openai_decision" => {
            let base = trimmed.unwrap_or(DEFAULT_OPENAI_BASE_URL).trim_end_matches('/');
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((url, AuthStyle::Bearer, ModelsResponseStyle::OpenAiData))
        }
        "jev" => {
            let base = trimmed.unwrap_or(DEFAULT_JEV_BASE_URL).trim_end_matches('/');
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((url, AuthStyle::Bearer, ModelsResponseStyle::OpenAiData))
        }
        "openai_compatible" | "jev_compatible" | "logprob" => {
            let base = trimmed
                .ok_or_else(|| "Enter a valid base_url before validating.".to_string())?
                .trim_end_matches('/');
            let url = if base.ends_with("/v1") || base.ends_with("/v1beta/openai") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((url, AuthStyle::Bearer, ModelsResponseStyle::OpenAiData))
        }
        other => Err(format!("Unsupported provider kind '{other}'")),
    }
}

fn extract_error_detail(body: &[u8]) -> Option<String> {
    let val: Value = serde_json::from_slice(body).ok()?;
    val.get("error")
        .and_then(|e| {
            e.as_str()
                .map(ToString::to_string)
                .or_else(|| e.get("message").and_then(Value::as_str).map(ToString::to_string))
        })
        .or_else(|| val.get("message").and_then(Value::as_str).map(ToString::to_string))
        .or_else(|| val.get("detail").and_then(Value::as_str).map(ToString::to_string))
        .map(|s| s.trim().replace(['\r', '\n'], " "))
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.chars().count() > MAX_ERROR_DETAIL_CHARS {
                let truncated: String = s.chars().take(MAX_ERROR_DETAIL_CHARS).collect();
                format!("{truncated}…")
            } else {
                s
            }
        })
}

fn parse_model_ids(body: &[u8], style: ModelsResponseStyle, kind: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_slice::<Value>(body) else {
        return Vec::new();
    };
    let mut set = BTreeSet::new();
    match style {
        ModelsResponseStyle::OpenAiData => {
            if let Some(items) = val.get("data").and_then(Value::as_array) {
                for item in items {
                    if let Some(id) = item.get("id").and_then(Value::as_str) {
                        let clean = id.trim().strip_prefix("models/").unwrap_or(id.trim());
                        if !clean.is_empty() {
                            set.insert(clean.to_string());
                        }
                    }
                }
            }
        }
        ModelsResponseStyle::GoogleModels => {
            if let Some(items) = val.get("models").and_then(Value::as_array) {
                for item in items {
                    let raw = item
                        .get("baseModelId")
                        .or_else(|| item.get("name"))
                        .and_then(Value::as_str);
                    if let Some(name) = raw {
                        let clean = name.trim().strip_prefix("models/").unwrap_or(name.trim());
                        if !clean.is_empty() {
                            set.insert(clean.to_string());
                        }
                    }
                }
            }
        }
    }

    let mut models: Vec<String> = set.into_iter().collect();
    if kind == "gemini_decision" {
        if !models.iter().any(|m| m == DEFAULT_GEMINI_DECISION_MODEL) {
            models.insert(0, DEFAULT_GEMINI_DECISION_MODEL.to_string());
        } else {
            models.sort_by_key(|m| {
                if m == DEFAULT_GEMINI_DECISION_MODEL {
                    0
                } else if m.contains("decision") {
                    1
                } else {
                    2
                }
            });
        }
    } else if kind == "openai_decision" {
        if !models.iter().any(|m| m == DEFAULT_OPENAI_DECISION_MODEL) {
            models.insert(0, DEFAULT_OPENAI_DECISION_MODEL.to_string());
        } else {
            models.sort_by_key(|m| {
                if m == DEFAULT_OPENAI_DECISION_MODEL {
                    0
                } else if m.contains("decision") || m.contains("luna") {
                    1
                } else {
                    2
                }
            });
        }
    }
    models
}

pub async fn fetch_ai_provider_models_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: FetchAiProviderModelsRequest,
) -> Result<FetchAiProviderModelsResult, String> {
    let kind = req.kind.trim().to_ascii_lowercase();
    if kind == "off" {
        return Ok(FetchAiProviderModelsResult {
            ok: true,
            models: Vec::new(),
            latency_ms: Some(0),
            message: "Offline profile does not require connectivity.".to_string(),
        });
    }

    let (url_str, auth_style, response_style) =
        resolve_models_endpoint(&kind, req.base_url.as_deref())?;
    let parsed_url = Url::parse(&url_str).map_err(|e| format!("Invalid URL '{url_str}': {e}"))?;
    if !matches!(parsed_url.scheme(), "http" | "https") {
        return Err("Endpoint URL must use http:// or https://".to_string());
    }

    let badge = classify_endpoint_privacy(&url_str).map_err(|e| e.to_string())?;
    if badge.is_cloud && parsed_url.scheme() != "https" {
        return Ok(FetchAiProviderModelsResult {
            ok: false,
            models: Vec::new(),
            latency_ms: None,
            message: "Cloud AI endpoints must use https://.".to_string(),
        });
    }
    let cfg = state.read_config()?;
    if cfg.privacy.local_only_mode && badge.is_cloud {
        return Ok(FetchAiProviderModelsResult {
            ok: false,
            models: Vec::new(),
            latency_ms: None,
            message: "Blocked by Local-Only mode in Privacy settings.".to_string(),
        });
    }

    let inline_key = req
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let stored_key = if inline_key.is_none() {
        if let Some(item) = req
            .keychain_item
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if is_disallowed_stored_secret_key(item) {
                return Err("Access to internal or account credentials is not permitted.".to_string());
            }
            if stored_keychain_item_matches_host(&cfg, item, &badge.host) {
                state
                    .secrets
                    .get_secret(item)
                    .ok()
                    .flatten()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    let secret = inline_key.or(stored_key);

    if badge.is_cloud && secret.is_none() {
        return Ok(FetchAiProviderModelsResult {
            ok: false,
            models: Vec::new(),
            latency_ms: None,
            message: "Enter an API key first to validate connectivity and load models.".to_string(),
        });
    }

    let client = hearth_core::ai_http::build_client(
        reqwest::Client::builder().timeout(FETCH_MODELS_TIMEOUT),
    )
    .map_err(|e| format!("Failed to build HTTP client: {}", e.without_url()))?;

    let mut builder = client.get(parsed_url.clone());
    if let Some(key) = secret.as_deref() {
        builder = match auth_style {
            AuthStyle::Bearer => builder.bearer_auth(key),
            AuthStyle::GoogleApiKey => builder.header("x-goog-api-key", key),
            AuthStyle::Anthropic => builder
                .header("x-api-key", key)
                .header("anthropic-version", ANTHROPIC_API_VERSION),
        };
    }

    let purpose = if req.role.eq_ignore_ascii_case("drafting") {
        NetworkLogPurpose::Draft
    } else {
        NetworkLogPurpose::Classify
    };
    let host = badge.host.clone();
    let path = parsed_url.path().to_string();
    let provider_id = format!("ai-models-{kind}");

    let started = Instant::now();
    let response = match builder.send().await {
        Ok(resp) => resp,
        Err(err) => {
            let duration_ms = started.elapsed().as_millis() as u64;
            let msg = if err.is_timeout() {
                "Connection timed out.".to_string()
            } else {
                format!("Connection failed: {}", err.without_url())
            };
            let entry = NetworkLogEntry {
                id: Uuid::new_v4().to_string(),
                purpose,
                provider_id,
                method: "GET".to_string(),
                host,
                path,
                status_code: None,
                bytes_sent: 0,
                bytes_received: 0,
                duration_ms,
                user_approved: true,
                error: Some(msg.clone()),
                throttled: false,
                retry_attempt: None,
                repair_count: None,
                created_at: Utc::now(),
            };
            let _ = state.db.insert_network_log(&entry);
            sink.emit_network_logged(NetworkLoggedEvent { entry });
            return Ok(FetchAiProviderModelsResult {
                ok: false,
                models: Vec::new(),
                latency_ms: Some(duration_ms),
                message: msg,
            });
        }
    };

    let status = response.status();
    let status_code = status.as_u16();
    if let Some(redirect_msg) = hearth_core::ai_http::redirect_error(status) {
        let duration_ms = started.elapsed().as_millis() as u64;
        let entry = NetworkLogEntry {
            id: Uuid::new_v4().to_string(),
            purpose,
            provider_id,
            method: "GET".to_string(),
            host,
            path,
            status_code: Some(status_code),
            bytes_sent: 0,
            bytes_received: 0,
            duration_ms,
            user_approved: true,
            error: Some(redirect_msg.clone()),
            throttled: false,
            retry_attempt: None,
            repair_count: None,
            created_at: Utc::now(),
        };
        let _ = state.db.insert_network_log(&entry);
        sink.emit_network_logged(NetworkLoggedEvent { entry });
        return Ok(FetchAiProviderModelsResult {
            ok: false,
            models: Vec::new(),
            latency_ms: Some(duration_ms),
            message: redirect_msg,
        });
    }

    let body = response.bytes().await.unwrap_or_default();
    let duration_ms = started.elapsed().as_millis() as u64;
    let ok = status.is_success();
    let log_error = if ok {
        None
    } else {
        Some(format!("HTTP {status_code}"))
    };
    let ui_error = if ok {
        None
    } else {
        Some(match extract_error_detail(&body) {
            Some(detail) => format!("HTTP {status_code}: {detail}"),
            None => format!("HTTP {status_code}"),
        })
    };

    let entry = NetworkLogEntry {
        id: Uuid::new_v4().to_string(),
        purpose,
        provider_id,
        method: "GET".to_string(),
        host,
        path,
        status_code: Some(status_code),
        bytes_sent: 0,
        bytes_received: body.len() as u64,
        duration_ms,
        user_approved: true,
        error: log_error,
        throttled: status_code == 429,
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    };
    let _ = state.db.insert_network_log(&entry);
    sink.emit_network_logged(NetworkLoggedEvent { entry });

    if !ok {
        return Ok(FetchAiProviderModelsResult {
            ok: false,
            models: Vec::new(),
            latency_ms: Some(duration_ms),
            message: ui_error.unwrap_or_else(|| format!("HTTP {status_code}")),
        });
    }

    let models = parse_model_ids(&body, response_style, &kind);
    let message = format!(
        "Connected ({duration_ms} ms) · {} model{} available.",
        models.len(),
        if models.len() == 1 { "" } else { "s" }
    );
    Ok(FetchAiProviderModelsResult {
        ok: true,
        models,
        latency_ms: Some(duration_ms),
        message,
    })
}

#[tauri::command]
pub async fn fetch_ai_provider_models(
    app: AppHandle,
    state: State<'_, AppState>,
    req: FetchAiProviderModelsRequest,
) -> Result<FetchAiProviderModelsResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    fetch_ai_provider_models_with_sink(&state, &sink, req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_models_endpoints_for_all_cloud_kinds() {
        let (u, _, _) = resolve_models_endpoint("anthropic", None).unwrap();
        assert_eq!(u, "https://api.anthropic.com/v1/models");
        let (u, _, _) = resolve_models_endpoint(
            "gemini",
            Some("https://generativelanguage.googleapis.com/v1beta/openai"),
        )
        .unwrap();
        assert_eq!(u, "https://generativelanguage.googleapis.com/v1beta/models");
        let (u, _, _) = resolve_models_endpoint("gemini_decision", None).unwrap();
        assert_eq!(u, "https://generativelanguage.googleapis.com/v1beta/models");
        let (u, _, _) = resolve_models_endpoint("openai", None).unwrap();
        assert_eq!(u, "https://api.openai.com/v1/models");
        let (u, _, _) = resolve_models_endpoint("openai_decision", None).unwrap();
        assert_eq!(u, "https://api.openai.com/v1/models");
    }

    #[test]
    fn parses_and_pins_decision_models() {
        let gemini_body = br#"{"models":[{"name":"models/gemini-2.5-flash"},{"name":"models/gemini-decision-2"}]}"#;
        let models = parse_model_ids(gemini_body, ModelsResponseStyle::GoogleModels, "gemini_decision");
        assert_eq!(models[0], "gemini-decision-2");
        assert!(models.contains(&"gemini-2.5-flash".to_string()));

        let openai_body = br#"{"data":[{"id":"gpt-4o"},{"id":"gpt-6-luna"}]}"#;
        let models = parse_model_ids(openai_body, ModelsResponseStyle::OpenAiData, "openai_decision");
        assert_eq!(models[0], "gpt-6-luna");
        assert!(models.contains(&"gpt-4o".to_string()));

        let anthropic_body = br#"{"data":[{"id":"claude-sonnet-4-20250514"}]}"#;
        let models = parse_model_ids(anthropic_body, ModelsResponseStyle::OpenAiData, "anthropic");
        assert_eq!(models, vec!["claude-sonnet-4-20250514"]);
    }

    #[test]
    fn guards_disallowed_keys_and_binds_stored_keys_to_profile_host() {
        assert!(is_disallowed_stored_secret_key("hearth.db.encryption_key"));
        assert!(is_disallowed_stored_secret_key("hearth.gmail.acc1.tokens"));
        assert!(is_disallowed_stored_secret_key("hearth.imap.acc1.password"));
        assert!(is_disallowed_stored_secret_key("hearth.caldav.c1.password"));
        assert!(is_disallowed_stored_secret_key("gmail_token:acc1"));
        assert!(!is_disallowed_stored_secret_key("hearth.jev"));

        let cfg = AppConfig::default();
        assert!(stored_keychain_item_matches_host(&cfg, "hearth.jev", "api.typesafe.ai"));
        assert!(!stored_keychain_item_matches_host(&cfg, "hearth.jev", "evil.example.com"));
        assert!(!stored_keychain_item_matches_host(&cfg, "hearth.unknown", "api.typesafe.ai"));
    }

    #[test]
    fn debug_redacts_api_key() {
        let req = FetchAiProviderModelsRequest {
            role: "drafting".into(),
            kind: "openai".into(),
            base_url: None,
            keychain_item: None,
            api_key: Some("sk-secret-value".into()),
        };
        let rendered = format!("{req:?}");
        assert!(!rendered.contains("sk-secret-value"));
        assert!(rendered.contains("[REDACTED]"));
    }
}
