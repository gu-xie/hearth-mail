use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    classify_endpoint_privacy, DraftProfile, DraftProfileKind, DraftProvider, DraftReplyMode,
    DraftRequest, DraftResponse, DraftTone, HealthStatus, HearthError, PrivacyBadge,
    ProviderHealth, Result, SecretStore,
};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::network_log::{build_draft_network_log_entry, NetworkLogSink};

const DEFAULT_TEMPERATURE: f32 = 0.4;
const MAX_THREAD_CONTEXT_CHARS: usize = 2_800;
const AUTO_GHOST_MAX_TOKENS: u32 = 240;
const PROMPTED_DRAFT_MAX_TOKENS: u32 = 512;

/// Computes `PrivacyBadge` strictly from a provider URL.
pub fn privacy_badge_for_url(base_url: &str) -> Result<PrivacyBadge> {
    classify_endpoint_privacy(base_url)
}

/// Offline rule-only stub (`kind = "off"`).
#[derive(Debug, Default, Clone)]
pub struct OffDraftProvider;

impl OffDraftProvider {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl DraftProvider for OffDraftProvider {
    fn id(&self) -> &str {
        "off"
    }

    async fn draft(&self, _req: DraftRequest) -> Result<DraftResponse> {
        Err(HearthError::Unsupported(
            "AI drafting is currently set to 'off'".to_string(),
        ))
    }

    async fn health(&self) -> Result<ProviderHealth> {
        Ok(ProviderHealth {
            provider_id: self.id().to_string(),
            status: HealthStatus::Disabled,
            latency_ms: Some(0),
            message: Some("Drafting disabled".to_string()),
            checked_at: Utc::now(),
        })
    }

    fn leaves_device(&self) -> bool {
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
struct ChatCompletionsRequest<'a> {
    model: &'a str,
    messages: Vec<ChatMessage>,
    temperature: f32,
    max_tokens: u32,
    stream: bool,
}

#[derive(Debug, Deserialize)]
struct ChatCompletionsResponse {
    #[serde(default)]
    choices: Vec<ChatChoice>,
}

#[derive(Debug, Deserialize)]
struct ChatChoice {
    message: Option<ChatChoiceMessage>,
    text: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ChatChoiceMessage {
    content: Option<String>,
}

/// OpenAI-compatible AI drafting provider (`/chat/completions` + `/models`).
///
/// HARD RULE #1: Produces review-only draft text; has zero email send capability.
/// HARD RULE #2: Reads optional Bearer token exclusively from `SecretStore`.
/// HARD RULE #3: Records every HTTP call to `NetworkLogSink` without secrets or email bodies.
pub struct OpenAiCompatibleDraftProvider {
    provider_id: String,
    base_url: String,
    model: String,
    keychain_item: Option<String>,
    privacy_badge: PrivacyBadge,
    timeout: Duration,
    temperature: f32,
    secrets: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: reqwest::Client,
}

impl OpenAiCompatibleDraftProvider {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        provider_id: impl Into<String>,
        base_url: impl Into<String>,
        model: impl Into<String>,
        keychain_item: Option<String>,
        timeout: Duration,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> Result<Self> {
        let provider_id = provider_id.into();
        let raw_base = base_url.into();
        let normalized_base = normalize_base_url(&raw_base)?;
        let privacy_badge = privacy_badge_for_url(&normalized_base)?;
        let model_str = model.into();
        let model = if model_str.trim().is_empty() {
            "default".to_string()
        } else {
            model_str.trim().to_string()
        };
        let effective_timeout = if timeout.is_zero() {
            Duration::from_millis(1)
        } else {
            timeout
        };
        let client = hearth_core::ai_http::build_client(reqwest::Client::builder().timeout(effective_timeout))
            .map_err(|e| HearthError::Provider {
                provider: provider_id.clone(),
                message: format!("failed to build HTTP client: {e}"),
            })?;

        Ok(Self {
            provider_id,
            base_url: normalized_base,
            model,
            keychain_item: keychain_item.and_then(|s| {
                let trimmed = s.trim().to_string();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            }),
            privacy_badge,
            timeout: effective_timeout,
            temperature: DEFAULT_TEMPERATURE,
            secrets,
            network_log,
            client,
        })
    }

    pub fn from_profile(
        provider_id: impl Into<String>,
        profile: &DraftProfile,
        timeout_ms: u64,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> Result<Self> {
        let provider_id = provider_id.into();
        if profile.kind != DraftProfileKind::OpenaiCompatible {
            return Err(HearthError::Config(format!(
                "drafting profile '{provider_id}' is not openai_compatible"
            )));
        }
        let base_url = profile.base_url.as_deref().ok_or_else(|| {
            HearthError::Config(format!(
                "drafting profile '{provider_id}' requires base_url"
            ))
        })?;
        let model = profile
            .model
            .clone()
            .unwrap_or_else(|| "default".to_string());
        Self::new(
            provider_id,
            base_url,
            model,
            profile.keychain_item.clone(),
            Duration::from_millis(timeout_ms.max(1)),
            secrets,
            network_log,
        )
    }

    pub fn with_temperature(mut self, temperature: f32) -> Self {
        self.temperature = temperature;
        self
    }

    pub fn privacy_badge(&self) -> &PrivacyBadge {
        &self.privacy_badge
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    /// Builds the OpenAI chat messages array for a `DraftRequest`.
    pub fn build_chat_messages(req: &DraftRequest) -> Vec<ChatMessage> {
        let tone_instruction = match req.tone {
            Some(DraftTone::Concise) => {
                "Tone: concise. Keep the draft brief, clear, and free of filler."
            }
            Some(DraftTone::Warm) => {
                "Tone: warm. Write a friendly, appreciative, and natural draft."
            }
            Some(DraftTone::Formal) => {
                "Tone: formal. Write a polished, respectful draft suitable for formal correspondence."
            }
            Some(DraftTone::Direct) => {
                "Tone: direct. Be straightforward, clear, and action-oriented."
            }
            None => "Tone: clear and professional.",
        };

        let (action_label, mode_instruction, default_instruction) = match req.reply_mode {
            DraftReplyMode::Reply => (
                "Reply",
                "Action: Reply. Draft a concise, direct reply addressed to the recipient(s) in To, \
                 matching greetings and pronouns to who is receiving the email.",
                "Draft a concise, context-aware reply to the recipient(s) in To for human review.",
            ),
            DraftReplyMode::ReplyAll => (
                "Reply All",
                "Action: Reply All. Draft a concise group reply accounting for everyone listed in \
                 To and Cc (use group-appropriate greetings/pronouns such as everyone/team or named \
                 recipients, and respect who is in To vs Cc).",
                "Draft a concise, context-aware group reply addressing everyone in To and Cc for human review.",
            ),
            DraftReplyMode::Forward => (
                "Forward",
                "Action: Forward. Draft a brief, natural forwarding introduction note for the \
                 recipient(s) in To and Cc explaining context or next steps. Do NOT repeat or copy \
                 the forwarded email verbatim (the original message is attached below automatically). \
                 If To is not yet specified, avoid inventing a specific recipient name.",
                "Draft a brief, natural forwarding introduction note for the recipient(s) in To and Cc \
                 explaining context or next steps, without repeating the forwarded email verbatim.",
            ),
        };

        let to_list: Vec<&str> = req
            .to
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let cc_list: Vec<&str> = req
            .cc
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let subject = req
            .subject
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let self_address = req
            .self_address
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let category = req
            .category
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let voice_instruction = match self_address {
            Some(sender) => format!("Write in the first-person voice of the sender ({sender})."),
            None => "Write in the user's first-person voice.".to_string(),
        };

        let category_instruction = category
            .and_then(|cat| build_category_guidance(cat, req.reply_mode))
            .map(|g| format!(" {g}"))
            .unwrap_or_default();

        let system_prompt = format!(
            "You draft email replies and forwarding notes for human review only (never sent automatically). \
             {mode_instruction}{category_instruction} \
             {voice_instruction} \
             {tone_instruction} \
             Output ONLY the plain email body text ready to insert directly into the compose editor. \
             Do not include a Subject: line, email headers, markdown code fences, or any preamble like 'Here is a draft:'."
        );

        let mut meta_lines = vec![format!("Action: {action_label}")];
        if let Some(cat) = category {
            meta_lines.push(format!("Category: {cat}"));
        }
        if let Some(sender) = self_address {
            meta_lines.push(format!("From: {sender}"));
        }
        if !to_list.is_empty() {
            meta_lines.push(format!("To: {}", to_list.join(", ")));
        } else if req.reply_mode == DraftReplyMode::Forward {
            meta_lines.push("To: (not yet specified)".to_string());
        }
        if !cc_list.is_empty() {
            meta_lines.push(format!("Cc: {}", cc_list.join(", ")));
        }
        if let Some(subj) = subject {
            meta_lines.push(format!("Subject: {subj}"));
        }

        let mut sections = vec![format!("Outgoing email metadata:\n{}", meta_lines.join("\n"))];

        if let Some(ctx) = req
            .thread_context
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let trimmed_ctx = trim_thread_context(ctx, MAX_THREAD_CONTEXT_CHARS);
            let ctx_heading = match req.reply_mode {
                DraftReplyMode::Forward => "Forwarded email context:",
                DraftReplyMode::Reply | DraftReplyMode::ReplyAll => "Thread context:",
            };
            sections.push(format!("{ctx_heading}\n{trimmed_ctx}"));
        }

        let instr = req.prompt.trim();
        let instructions_body = if instr.is_empty() {
            default_instruction
        } else {
            instr
        };
        sections.push(format!("Instructions:\n{instructions_body}"));

        let user_prompt = sections.join("\n\n");

        vec![
            ChatMessage {
                role: "system".to_string(),
                content: system_prompt,
            },
            ChatMessage {
                role: "user".to_string(),
                content: user_prompt,
            },
        ]
    }

    fn resolve_bearer_token(&self) -> Result<Option<String>> {
        let Some(item_key) = &self.keychain_item else {
            return Ok(None);
        };
        let secret = self.secrets.get_secret(item_key)?;
        match secret {
            Some(val) if !val.trim().is_empty() => Ok(Some(val)),
            _ => Err(HearthError::SecretStore(format!(
                "missing API key in SecretStore for keychain_item '{item_key}'"
            ))),
        }
    }

    fn endpoint_url_and_path(&self, suffix: &str) -> Result<(String, String)> {
        let full = format!("{}/{}", self.base_url.trim_end_matches('/'), suffix.trim_start_matches('/'));
        let parsed = Url::parse(&full).map_err(|e| {
            HearthError::InvalidUrl(format!("invalid drafting endpoint '{full}': {e}"))
        })?;
        Ok((full, parsed.path().to_string()))
    }
}

#[async_trait]
impl DraftProvider for OpenAiCompatibleDraftProvider {
    fn id(&self) -> &str {
        &self.provider_id
    }

    async fn draft(&self, req: DraftRequest) -> Result<DraftResponse> {
        let has_prompt = !req.prompt.trim().is_empty();
        let has_ctx = req
            .thread_context
            .as_deref()
            .is_some_and(|c| !c.trim().is_empty());
        if !has_prompt && !has_ctx {
            return Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: "draft prompt and thread_context cannot both be empty".to_string(),
            });
        }

        let token = self.resolve_bearer_token()?;
        let (url, path) = self.endpoint_url_and_path("chat/completions")?;

        let max_tokens = if has_prompt {
            PROMPTED_DRAFT_MAX_TOKENS
        } else {
            AUTO_GHOST_MAX_TOKENS
        };
        let payload = ChatCompletionsRequest {
            model: &self.model,
            messages: Self::build_chat_messages(&req),
            temperature: self.temperature,
            max_tokens,
            stream: false,
        };
        let body_bytes = serde_json::to_vec(&payload)
            .map_err(|e| HearthError::Serialization(format!("failed to serialize draft request: {e}")))?;
        let bytes_sent = body_bytes.len() as u64;

        let mut builder = self
            .client
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body_bytes);
        if let Some(bearer) = token {
            builder = builder.bearer_auth(bearer);
        }

        let start = Instant::now();
        let response = match builder.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let duration_ms = start.elapsed().as_millis() as u64;
                let summary = summarize_reqwest_error(&err);
                self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "POST",
                    &self.privacy_badge.host,
                    &path,
                    None,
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
            let err_msg = format!("HTTP {} from drafting endpoint", status.as_u16());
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

        let parsed: ChatCompletionsResponse = match serde_json::from_slice(&resp_bytes) {
            Ok(p) => p,
            Err(err) => {
                let err_msg = format!("invalid OpenAI response JSON: {err}");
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

        let draft_text = extract_draft_text(&parsed);
        let Some(body_text) = draft_text else {
            let err_msg = "OpenAI response contained no draft choices".to_string();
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

        Ok(DraftResponse {
            request_id: req.request_id,
            provider_id: self.provider_id.clone(),
            model: self.model.clone(),
            subject_suggestion: None,
            body_text,
            latency_ms: duration_ms,
            leaves_device: self.leaves_device(),
        })
    }

    async fn health(&self) -> Result<ProviderHealth> {
        let token = match self.resolve_bearer_token() {
            Ok(t) => t,
            Err(err) => {
                return Ok(ProviderHealth {
                    provider_id: self.provider_id.clone(),
                    status: HealthStatus::Degraded,
                    latency_ms: None,
                    message: Some(err.to_string()),
                    checked_at: Utc::now(),
                });
            }
        };

        let (url, path) = self.endpoint_url_and_path("models")?;
        let mut builder = self.client.get(&url);
        if let Some(bearer) = token {
            builder = builder.bearer_auth(bearer);
        }

        let start = Instant::now();
        let response = match builder.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let duration_ms = start.elapsed().as_millis() as u64;
                let summary = summarize_reqwest_error(&err);
                self.network_log.record(build_draft_network_log_entry(
                    &self.provider_id,
                    "GET",
                    &self.privacy_badge.host,
                    &path,
                    None,
                    0,
                    0,
                    duration_ms,
                    true,
                    Some(summary.clone()),
                ))?;
                return Ok(ProviderHealth {
                    provider_id: self.provider_id.clone(),
                    status: HealthStatus::Unavailable,
                    latency_ms: Some(duration_ms),
                    message: Some(summary),
                    checked_at: Utc::now(),
                });
            }
        };

        let status = response.status();
        let redirect_error = hearth_core::ai_http::redirect_error(status);
        let bytes_received = if redirect_error.is_some() {
            0
        } else {
            response.bytes().await.map(|b| b.len() as u64).unwrap_or(0)
        };
        let duration_ms = start.elapsed().as_millis() as u64;

        let (health_status, message, error_log) = if status.is_success() {
            (
                HealthStatus::Healthy,
                Some(format!("OK ({})", self.privacy_badge.label)),
                None,
            )
        } else if matches!(status.as_u16(), 401 | 403 | 429) {
            let msg = format!("HTTP {} from health check", status.as_u16());
            (HealthStatus::Degraded, Some(msg.clone()), Some(msg))
        } else {
            let msg = redirect_error
                .unwrap_or_else(|| format!("HTTP {} from health check", status.as_u16()));
            (HealthStatus::Unavailable, Some(msg.clone()), Some(msg))
        };

        self.network_log.record(build_draft_network_log_entry(
            &self.provider_id,
            "GET",
            &self.privacy_badge.host,
            &path,
            Some(status.as_u16()),
            0,
            bytes_received,
            duration_ms,
            true,
            error_log,
        ))?;

        Ok(ProviderHealth {
            provider_id: self.provider_id.clone(),
            status: health_status,
            latency_ms: Some(duration_ms),
            message,
            checked_at: Utc::now(),
        })
    }

    fn leaves_device(&self) -> bool {
        self.privacy_badge.leaves_device
    }
}

fn build_category_guidance(category: &str, reply_mode: DraftReplyMode) -> Option<String> {
    let normalized = category
        .trim()
        .to_ascii_lowercase()
        .strip_prefix("cat-")
        .unwrap_or(&category.trim().to_ascii_lowercase())
        .replace(['-', '_', ' '], "");
    match normalized.as_str() {
        "important" | "needsreply" => Some(format!(
            "Category guidance ({category}): Give a concise, decisive, action-oriented response."
        )),
        "newsletters" | "newsletter" | "receipts" | "receipt"
            if reply_mode == DraftReplyMode::Forward =>
        {
            Some(format!(
                "Category guidance ({category}): Write a brief 1-sentence sharing note highlighting why you are forwarding this."
            ))
        }
        _ => None,
    }
}

fn is_quote_boundary_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("-----original message-----")
        || lower.starts_with("---------- forwarded message")
        || lower.starts_with("begin forwarded message:")
    {
        return true;
    }
    if lower.starts_with("on ") && lower.ends_with("wrote:") {
        return true;
    }
    false
}

fn trim_thread_context(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }

    // Prefer keeping the non-quoted leading content before long quoted reply chains.
    let mut primary_lines = Vec::new();
    let mut consecutive_quotes = 0usize;
    for line in trimmed.lines() {
        if !primary_lines.is_empty() && is_quote_boundary_line(line) {
            break;
        }
        if line.trim_start().starts_with('>') {
            consecutive_quotes += 1;
            if consecutive_quotes >= 3 && !primary_lines.is_empty() {
                break;
            }
            continue;
        }
        consecutive_quotes = 0;
        primary_lines.push(line);
    }

    let candidate = primary_lines.join("\n").trim().to_string();
    let source = if candidate.chars().count() >= 40 {
        candidate
    } else {
        trimmed.to_string()
    };

    if source.chars().count() <= max_chars {
        return source;
    }

    let cutoff_byte = source
        .char_indices()
        .nth(max_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(source.len());
    let slice = &source[..cutoff_byte];
    let clean_slice = slice
        .rfind(|c: char| c.is_whitespace())
        .filter(|&pos| pos >= cutoff_byte.saturating_sub(120))
        .map(|pos| &slice[..pos])
        .unwrap_or(slice)
        .trim_end();
    format!("{clean_slice}…")
}

fn normalize_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed)
        .map_err(|e| HearthError::InvalidUrl(format!("invalid endpoint URL '{raw}': {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(HearthError::InvalidUrl(format!(
            "drafting endpoint URL '{raw}' must use http or https"
        )));
    }
    Ok(trimmed.to_string())
}

fn clean_draft_output(raw: &str) -> String {
    let mut text = raw.trim();

    // Strip a single wrapping markdown code fence if the model emitted one despite instructions.
    if let Some(after_open) = text.strip_prefix("```") {
        if let Some(first_nl) = after_open.find('\n') {
            let inner = &after_open[first_nl + 1..];
            if let Some(without_close) = inner.trim_end().strip_suffix("```") {
                text = without_close.trim();
            }
        }
    }

    // Strip a leading `Subject: ...` header line if the model slipped one in.
    if let Some(first_nl) = text.find('\n') {
        let first_line = text[..first_nl].trim();
        if first_line.len() >= "subject:".len()
            && first_line[.."subject:".len()].eq_ignore_ascii_case("subject:")
        {
            text = text[first_nl + 1..].trim_start();
        }
    }

    text.trim().to_string()
}

fn extract_draft_text(parsed: &ChatCompletionsResponse) -> Option<String> {
    let choice = parsed.choices.first()?;
    let raw = choice
        .message
        .as_ref()
        .and_then(|m| m.content.as_deref())
        .or(choice.text.as_deref())?;
    let cleaned = clean_draft_output(raw);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn summarize_reqwest_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "connection failed".to_string()
    } else {
        "HTTP transport error".to_string()
    }
}
