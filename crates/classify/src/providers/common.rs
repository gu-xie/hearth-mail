use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use hearth_core::{
    DecisionRequest, DecisionResponse, HealthStatus, HearthError, LabelScore, ProviderHealth,
    Result, SecretStore,
};
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

use crate::http::{execute_logged_request, join_endpoint_url};
use crate::network_log::NetworkLogSink;

#[derive(Debug, Serialize)]
pub(crate) struct RemoteDecisionPayload<'a> {
    pub request_id: &'a str,
    pub task: hearth_core::DecisionTaskKind,
    pub question: &'a str,
    pub input_text: &'a str,
    pub labels: &'a [String],
    pub context: &'a Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<&'a str>,
}

pub(crate) fn read_optional_secret(
    secret_store: &dyn SecretStore,
    keychain_item: Option<&str>,
    require_key: bool,
    provider_id: &str,
) -> Result<Option<String>> {
    match keychain_item {
        Some(item_key) => match secret_store.get_secret(item_key)? {
            Some(secret) if !secret.trim().is_empty() => Ok(Some(secret)),
            _ => Err(HearthError::SecretStore(format!(
                "missing secret in Keychain for '{item_key}' (provider '{provider_id}')"
            ))),
        },
        None if require_key => Err(HearthError::SecretStore(format!(
            "provider '{provider_id}' requires keychain_item to be configured"
        ))),
        None => Ok(None),
    }
}

pub(crate) async fn check_remote_health(
    client: &Client,
    sink: &Arc<dyn NetworkLogSink>,
    provider_id: &str,
    base_url: &str,
    health_path: &str,
    bearer_token: Option<&str>,
) -> Result<ProviderHealth> {
    let url = join_endpoint_url(base_url, health_path)?;
    match execute_logged_request(
        client,
        sink,
        provider_id,
        reqwest::Method::GET,
        &url,
        bearer_token,
        None,
    )
    .await
    {
        Ok(resp) => {
            let (status, message) = map_health_response(resp.status, &resp.body);
            Ok(ProviderHealth {
                provider_id: provider_id.to_string(),
                status,
                latency_ms: Some(resp.duration_ms),
                message: Some(message),
                checked_at: Utc::now(),
            })
        }
        Err(err) => Ok(ProviderHealth {
            provider_id: provider_id.to_string(),
            status: HealthStatus::Unavailable,
            latency_ms: None,
            message: Some(err.to_string()),
            checked_at: Utc::now(),
        }),
    }
}

fn map_health_response(status_code: u16, body: &[u8]) -> (HealthStatus, String) {
    if (200..300).contains(&status_code) {
        if let Ok(json) = serde_json::from_slice::<Value>(body) {
            if let Some(status_str) = json.get("status").and_then(|v| v.as_str()) {
                match status_str.to_ascii_lowercase().as_str() {
                    "degraded" | "loading" | "loading model" => {
                        return (HealthStatus::Degraded, format!("Provider status: {status_str}"));
                    }
                    "unavailable" | "error" | "down" => {
                        return (
                            HealthStatus::Unavailable,
                            format!("Provider status: {status_str}"),
                        );
                    }
                    _ => {}
                }
            }
        }
        (HealthStatus::Healthy, format!("HTTP {status_code} OK"))
    } else if status_code == 429 {
        (HealthStatus::Degraded, "HTTP 429 rate limited".to_string())
    } else if status_code == 401 || status_code == 403 {
        (
            HealthStatus::Unavailable,
            format!("Authentication failed (HTTP {status_code})"),
        )
    } else {
        (
            HealthStatus::Unavailable,
            format!("Health check returned HTTP {status_code}"),
        )
    }
}

pub(crate) fn parse_native_jev_response(
    provider_id: &str,
    default_model: &str,
    leaves_device: bool,
    req: &DecisionRequest,
    body: &[u8],
    measured_latency_ms: u64,
) -> Result<DecisionResponse> {
    let val: Value = serde_json::from_slice(body).map_err(|e| {
        HearthError::Serialization(format!("failed to decode JSON decision response: {e}"))
    })?;
    parse_jev_value(provider_id, default_model, leaves_device, req, &val, measured_latency_ms)
}

pub(crate) fn parse_jev_value(
    provider_id: &str,
    default_model: &str,
    leaves_device: bool,
    req: &DecisionRequest,
    val: &Value,
    measured_latency_ms: u64,
) -> Result<DecisionResponse> {
    let obj = val.as_object().ok_or_else(|| {
        HearthError::Serialization("decision response JSON must be an object".to_string())
    })?;

    // Unwrap nested envelopes (`result`, `decision`, `data`) if present and top-level has no label/scores.
    for wrapper_key in ["result", "decision", "data"] {
        if !obj.contains_key("label") && !obj.contains_key("scores") {
            if let Some(inner) = obj.get(wrapper_key) {
                if inner.is_object() {
                    return parse_jev_value(
                        provider_id,
                        default_model,
                        leaves_device,
                        req,
                        inner,
                        measured_latency_ms,
                    );
                }
            }
        }
    }

    let scores = parse_scores(obj.get("scores"))?;

    let mut label = obj
        .get("label")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut confidence = obj.get("confidence").and_then(|v| v.as_f64());

    if label.is_none() && !scores.is_empty() {
        if let Some(best) = scores
            .iter()
            .max_by(|a, b| a.probability.total_cmp(&b.probability))
        {
            label = Some(best.label.clone());
            if confidence.is_none() {
                confidence = Some(best.probability);
            }
        }
    }

    let confidence = confidence.unwrap_or_else(|| {
        if let Some(ref chosen) = label {
            scores
                .iter()
                .find(|s| s.label == *chosen)
                .map(|s| s.probability)
                .unwrap_or(0.0)
        } else {
            0.0
        }
    });

    if !confidence.is_finite() {
        return Err(HearthError::Serialization(
            "decision confidence is not a finite number".to_string(),
        ));
    }

    if label.is_none() && obj.get("label").is_none() && obj.get("scores").is_none() {
        return Err(HearthError::Serialization(
            "decision response missing 'label' and 'scores'".to_string(),
        ));
    }

    let model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .unwrap_or_else(|| default_model.to_string());

    let raw_score = obj.get("raw_score").and_then(|v| v.as_f64());
    let latency_ms = obj
        .get("latency_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(measured_latency_ms);

    Ok(DecisionResponse {
        request_id: req.request_id.clone(),
        provider_id: provider_id.to_string(),
        model,
        label,
        confidence: confidence.clamp(0.0, 1.0),
        scores,
        raw_score,
        latency_ms,
        leaves_device,
    })
}

fn parse_scores(raw: Option<&Value>) -> Result<Vec<LabelScore>> {
    let Some(val) = raw else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    if let Some(arr) = val.as_array() {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let label = item
                .get("label")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    HearthError::Serialization("score item missing string 'label'".to_string())
                })?;
            let probability = item
                .get("probability")
                .or_else(|| item.get("score"))
                .and_then(|v| v.as_f64())
                .ok_or_else(|| {
                    HearthError::Serialization("score item missing numeric 'probability'".to_string())
                })?;
            out.push(LabelScore {
                label: label.to_string(),
                probability,
            });
        }
        return Ok(out);
    }
    if let Some(map) = val.as_object() {
        let parsed: HashMap<String, f64> = map
            .iter()
            .filter_map(|(k, v)| v.as_f64().map(|p| (k.clone(), p)))
            .collect();
        let mut out: Vec<LabelScore> = parsed
            .into_iter()
            .map(|(label, probability)| LabelScore { label, probability })
            .collect();
        out.sort_by(|a, b| b.probability.total_cmp(&a.probability));
        return Ok(out);
    }
    Err(HearthError::Serialization(
        "decision 'scores' must be an array or object".to_string(),
    ))
}
