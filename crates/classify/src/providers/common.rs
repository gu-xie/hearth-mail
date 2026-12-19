use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use chrono::Utc;
use hearth_core::{
    DecisionRequest, DecisionResponse, DecisionTaskKind, HealthStatus, HearthError, LabelScore,
    MultiDecisionAnswer, MultiDecisionQuestion, MultiDecisionRequest, MultiDecisionResponse,
    ProviderHealth, Result, SecretStore,
};
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

use crate::http::{execute_logged_request_with_headers, join_endpoint_url};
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

/// Returns a model-friendly criterion description for a category slug (including the built-in
/// `spam` quarantine target), honoring optional overrides under `context["label_descriptions"]`.
pub fn label_criterion_description(label: &str, context: Option<&Value>) -> String {
    if let Some(custom) = context
        .and_then(|v| v.get("label_descriptions"))
        .and_then(|v| v.get(label))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return custom.to_string();
    }

    match label.trim().to_ascii_lowercase().as_str() {
        "primary" | "cat-primary" => {
            "Primary — direct personal conversations, one-to-one messages from people, work discussions, and correspondence that does not belong in Social, Promotions, Updates, or Forums."
                .to_string()
        }
        "social" | "cat-social" => {
            "Social — Reddit digests and notifications, LinkedIn activity including 'messaged you' emails (excluding security alerts and LinkedIn Editors newsletters), and social network notifications."
                .to_string()
        }
        "promotions" | "cat-promotions" => {
            "Promotions — marketing mail, sales, discounts, coupons, credit card offers, surveys, feedback requests, promotional outreach, and subscribed newsletters or editorial digests."
                .to_string()
        }
        "updates" | "cat-updates" => {
            "Updates — automated transactional and account updates: receipts, invoices, order confirmations, package shipping and travel confirmations, security alerts, trading alerts, and system notifications."
                .to_string()
        }
        "forums" | "cat-forums" => {
            "Forums — mailing lists, discussion groups, Google Groups, Mailman lists, and online forum threads."
                .to_string()
        }
        "needs-reply" | "cat-needs-reply" => {
            "Needs Reply — a real person is directly waiting on your reply or action. Calendar 'Accepted:' replies, brief thank-you notes, and bulk/automated mail do NOT qualify."
                .to_string()
        }
        "receipts" | "cat-receipts" => {
            "Receipts & Purchases — money out, money back, or subscription changes: receipts, invoices, order confirmations, refunds, payments, billing statements, utility bills, autopay notices, renewals, and subscription cancellations (never sales or promotions)."
                .to_string()
        }
        "shipping" | "cat-shipping" => {
            "Shipping & Deliveries — package tracking, carrier updates (USPS, Informed Delivery, UPS, FedEx, DHL), shipped/out-for-delivery/delivered notices, and travel confirmations (flights, hotels, car rentals, boarding passes, e-tickets)."
                .to_string()
        }
        "security" | "cat-security" => {
            "Security & Account — sign-in alerts, new device logins, verification/2FA/OTP codes, password changes or resets, suspicious activity, data breaches, account access grants, and card fraud alerts."
                .to_string()
        }
        "notifications" | "cat-notifications" => {
            "Notifications — automated status updates, trading/brokerage order alerts, CI/dev/app alerts, completed e-signature notices, calendar RSVP replies, and service notices that do not fit Receipts, Shipping, or Security."
                .to_string()
        }
        "spam" | "cat-spam" => {
            "Spam — unsolicited bulk junk, phishing, scams, spoofed senders, or unwanted cold spam that should be quarantined out of the inbox"
                .to_string()
        }
        _ => label.to_string(),
    }
}

/// Formats a compact bullet list of allowed labels and their descriptions for LLM prompts.
pub(crate) fn format_label_definitions(labels: &[String], context: Option<&Value>) -> String {
    labels
        .iter()
        .map(|label| format!("- {}: {}", label, label_criterion_description(label, context)))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn read_optional_secret(
    secret_store: &dyn SecretStore,
    keychain_item: Option<&str>,
    require_key: bool,
    provider_id: &str,
) -> Result<Option<String>> {
    let normalized_item = keychain_item.map(str::trim).filter(|s| !s.is_empty());
    match normalized_item {
        Some(item_key) => match secret_store.get_secret(item_key)? {
            Some(secret) if !secret.trim().is_empty() => Ok(Some(secret)),
            _ => Err(HearthError::SecretStore(format!(
                "missing secret in Keychain for '{item_key}' (provider '{provider_id}')"
            ))),
        },
        None if require_key => Err(HearthError::SecretStore(format!(
            "provider '{provider_id}' requires an API key in Keychain before any mail text can leave this device"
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
    check_remote_health_with_headers(
        client,
        sink,
        provider_id,
        base_url,
        health_path,
        bearer_token,
        &[],
    )
    .await
}

pub(crate) async fn check_remote_health_with_headers(
    client: &Client,
    sink: &Arc<dyn NetworkLogSink>,
    provider_id: &str,
    base_url: &str,
    health_path: &str,
    bearer_token: Option<&str>,
    extra_headers: &[(&str, &str)],
) -> Result<ProviderHealth> {
    let url = join_endpoint_url(base_url, health_path)?;
    match execute_logged_request_with_headers(
        client,
        sink,
        provider_id,
        reqwest::Method::GET,
        &url,
        bearer_token,
        extra_headers,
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

pub(crate) fn extract_error_detail(body: &[u8]) -> Option<String> {
    let val = serde_json::from_slice::<Value>(body).ok()?;
    val.get("detail")
        .and_then(|d| {
            d.as_str()
                .map(ToString::to_string)
                .or_else(|| d.get("message").and_then(|m| m.as_str()).map(ToString::to_string))
        })
        .or_else(|| {
            val.get("error").and_then(|e| {
                e.as_str()
                    .map(ToString::to_string)
                    .or_else(|| e.get("message").and_then(|m| m.as_str()).map(ToString::to_string))
            })
        })
        .or_else(|| val.get("message").and_then(|m| m.as_str()).map(ToString::to_string))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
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
        let msg = match extract_error_detail(body) {
            Some(detail) => format!("Authentication failed (HTTP {status_code}): {detail}"),
            None => format!("Authentication failed (HTTP {status_code})"),
        };
        (HealthStatus::Unavailable, msg)
    } else {
        let msg = match extract_error_detail(body) {
            Some(detail) => format!("Health check returned HTTP {status_code}: {detail}"),
            None => format!("Health check returned HTTP {status_code}"),
        };
        (HealthStatus::Unavailable, msg)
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

    // Parse TypeSafe System One response format:
    // `{ "model": "jev-1.13.0", "answers": { "category": { "type": "choice", "choice": "...", "probabilities": {...}, "confidence": 0.97 } } }`
    if !obj.contains_key("label") && !obj.contains_key("scores") {
        if let Some(answers) = obj.get("answers").and_then(|v| v.as_object()) {
            let answer_val = answers
                .get("category")
                .or_else(|| answers.values().next())
                .and_then(|v| v.as_object());
            if let Some(ans) = answer_val {
                let top_model = obj
                    .get("model")
                    .and_then(|v| v.as_str())
                    .unwrap_or(default_model);
                let scores = parse_scores(ans.get("probabilities").or_else(|| ans.get("scores")))?;
                let mut label = ans
                    .get("choice")
                    .or_else(|| ans.get("label"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let mut confidence = ans.get("confidence").and_then(|v| v.as_f64());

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
                return Ok(DecisionResponse {
                    request_id: req.request_id.clone(),
                    provider_id: provider_id.to_string(),
                    model: top_model.to_string(),
                    label,
                    confidence: confidence.clamp(0.0, 1.0),
                    scores,
                    raw_score: ans.get("raw_score").and_then(|v| v.as_f64()),
                    latency_ms: obj
                        .get("latency_ms")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(measured_latency_ms),
                    leaves_device,
                });
            }
        }
    }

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

/// Serializes a map of [`MultiDecisionQuestion`] entries into the wire JSON object accepted
/// by Gemini Decisions API (`/v1beta/decisions`) and TypeSafe System One (`/v1/systemone`).
pub(crate) fn serialize_multi_questions(
    questions: &BTreeMap<String, MultiDecisionQuestion>,
    allow_score: bool,
) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    for (key, q) in questions {
        match q {
            MultiDecisionQuestion::Choice {
                instructions,
                criteria,
            } => {
                out.insert(
                    key.clone(),
                    serde_json::json!({
                        "type": "choice",
                        "instructions": instructions,
                        "criteria": criteria,
                    }),
                );
            }
            MultiDecisionQuestion::Noul { instructions } => {
                out.insert(
                    key.clone(),
                    serde_json::json!({
                        "type": "noul",
                        "instructions": instructions,
                    }),
                );
            }
            MultiDecisionQuestion::Score {
                instructions,
                criteria,
            } => {
                if allow_score {
                    out.insert(
                        key.clone(),
                        serde_json::json!({
                            "type": "score",
                            "instructions": instructions,
                            "criteria": criteria,
                        }),
                    );
                }
            }
        }
    }
    out
}

/// Parses a multi-question `answers` JSON payload from Gemini Decisions API or TypeSafe Jev.
pub(crate) fn parse_multi_decision_response(
    provider_id: &str,
    default_model: &str,
    leaves_device: bool,
    req: &MultiDecisionRequest,
    body: &[u8],
    measured_latency_ms: u64,
) -> Result<MultiDecisionResponse> {
    let val: Value = serde_json::from_slice(body).map_err(|e| {
        HearthError::Serialization(format!("failed to decode multi-decision JSON response: {e}"))
    })?;
    let obj = val.as_object().ok_or_else(|| {
        HearthError::Serialization("multi-decision response JSON must be an object".to_string())
    })?;
    let answers_obj = obj
        .get("answers")
        .and_then(|v| v.as_object())
        .ok_or_else(|| {
            HearthError::Serialization("multi-decision response missing 'answers' object".to_string())
        })?;

    let model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or(default_model)
        .to_string();

    let input_tokens = obj.get("usage").and_then(|u| {
        u.get("total_input_tokens")
            .or_else(|| u.get("input_tokens"))
            .or_else(|| u.get("total_tokens"))
            .and_then(|v| v.as_u64())
    });

    let mut answers = BTreeMap::new();
    for (q_key, raw_ans) in answers_obj {
        let Some(ans) = raw_ans.as_object() else {
            continue;
        };
        let q_type = ans
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("choice")
            .to_ascii_lowercase();

        match q_type.as_str() {
            "noul" => {
                let prob = ans
                    .get("noul")
                    .or_else(|| ans.get("probability"))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                if !prob.is_finite() {
                    continue;
                }
                let prob = prob.clamp(0.0, 1.0);
                let conf = ans
                    .get("confidence")
                    .and_then(|v| v.as_f64())
                    .filter(|v| v.is_finite())
                    .map(|v| v.clamp(0.0, 1.0))
                    .unwrap_or(prob);
                answers.insert(
                    q_key.clone(),
                    MultiDecisionAnswer {
                        kind: DecisionTaskKind::YesNo,
                        choice: None,
                        confidence: conf,
                        noul: Some(prob),
                        score: None,
                        probabilities: Vec::new(),
                    },
                );
            }
            "score" => {
                let score_val = ans
                    .get("score")
                    .and_then(|v| v.as_f64())
                    .filter(|v| v.is_finite());
                let conf = ans
                    .get("confidence")
                    .and_then(|v| v.as_f64())
                    .filter(|v| v.is_finite())
                    .map(|v| v.clamp(0.0, 1.0))
                    .unwrap_or(0.0);
                let probs = parse_scores(ans.get("probabilities")).unwrap_or_default();
                answers.insert(
                    q_key.clone(),
                    MultiDecisionAnswer {
                        kind: DecisionTaskKind::Score,
                        choice: None,
                        confidence: conf,
                        noul: None,
                        score: score_val,
                        probabilities: probs,
                    },
                );
            }
            _ => {
                let probs =
                    parse_scores(ans.get("probabilities").or_else(|| ans.get("scores")))
                        .unwrap_or_default();
                let mut choice = ans
                    .get("choice")
                    .or_else(|| ans.get("label"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let mut conf = ans
                    .get("confidence")
                    .and_then(|v| v.as_f64())
                    .filter(|v| v.is_finite());
                if choice.is_none() && !probs.is_empty() {
                    if let Some(best) = probs
                        .iter()
                        .max_by(|a, b| a.probability.total_cmp(&b.probability))
                    {
                        choice = Some(best.label.clone());
                        if conf.is_none() {
                            conf = Some(best.probability);
                        }
                    }
                }
                let confidence = conf
                    .unwrap_or_else(|| {
                        choice
                            .as_deref()
                            .and_then(|c| probs.iter().find(|s| s.label == c))
                            .map(|s| s.probability)
                            .unwrap_or(0.0)
                    })
                    .clamp(0.0, 1.0);
                answers.insert(
                    q_key.clone(),
                    MultiDecisionAnswer {
                        kind: DecisionTaskKind::Choice,
                        choice,
                        confidence,
                        noul: None,
                        score: None,
                        probabilities: probs,
                    },
                );
            }
        }
    }

    Ok(MultiDecisionResponse {
        request_id: req.request_id.clone(),
        provider_id: provider_id.to_string(),
        model,
        answers,
        latency_ms: obj
            .get("latency_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(measured_latency_ms),
        leaves_device,
        input_tokens,
    })
}
