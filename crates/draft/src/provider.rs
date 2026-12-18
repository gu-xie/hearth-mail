use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    classify_endpoint_privacy, DraftProfile, DraftProfileKind, DraftProvider, DraftReplyMode,
    DraftRequest, DraftResponse, DraftSuggestionKind, DraftTone, HealthStatus, HearthError,
    PrivacyBadge, ProviderHealth, Result, SecretStore,
};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::network_log::{build_draft_network_log_entry, NetworkLogSink};

const DEFAULT_TEMPERATURE: f32 = 0.4;
const MAX_THREAD_CONTEXT_CHARS: usize = 2_800;
const MAX_TYPED_PREFIX_CHARS: usize = 1_000;
const INITIAL_GHOST_MAX_TOKENS: u32 = 240;
const CONTINUATION_GHOST_MAX_TOKENS: u32 = 60;
const PROMPTED_DRAFT_MAX_TOKENS: u32 = 512;
const DRAFT_START_MARKER: &str = "<<<DRAFT_START>>>";
const CURSOR_MARKER: &str = "<<<CURSOR>>>";
const CONTINUATION_STOP_SEQUENCES: &[&str] = &["\n\n"];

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
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop: Option<&'static [&'static str]>,
}

#[derive(Debug, Clone, Copy, Default)]
struct ChatRequestOverrides {
    omit_reasoning_effort: bool,
    omit_stop: bool,
    max_tokens: Option<u32>,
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
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ChatChoiceMessage {
    content: Option<String>,
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default)]
    reasoning_content: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpenAiErrorEnvelope {
    error: Option<OpenAiErrorDetail>,
}

#[derive(Debug, Deserialize)]
struct OpenAiErrorDetail {
    message: Option<String>,
}

enum ChatAttemptOutcome {
    Success {
        body_text: String,
        latency_ms: u64,
    },
    HttpError {
        status: u16,
        detail: Option<String>,
    },
    EmptySuggestion {
        reasoning_exhausted: bool,
    },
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
        Self::with_http_builder(
            provider_id,
            base_url,
            model,
            keychain_item,
            timeout,
            secrets,
            network_log,
            reqwest::Client::builder(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_http_builder(
        provider_id: impl Into<String>,
        base_url: impl Into<String>,
        model: impl Into<String>,
        keychain_item: Option<String>,
        timeout: Duration,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        builder: reqwest::ClientBuilder,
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
        let client = hearth_core::ai_http::build_client(builder.timeout(effective_timeout))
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
        Self::from_profile_with_http_builder(
            provider_id,
            profile,
            timeout_ms,
            secrets,
            network_log,
            reqwest::Client::builder(),
        )
    }

    pub fn from_profile_with_http_builder(
        provider_id: impl Into<String>,
        profile: &DraftProfile,
        timeout_ms: u64,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        builder: reqwest::ClientBuilder,
    ) -> Result<Self> {
        let provider_id = provider_id.into();
        if !matches!(
            profile.kind,
            DraftProfileKind::OpenaiCompatible | DraftProfileKind::Openai | DraftProfileKind::Gemini
        ) {
            return Err(HearthError::Config(format!(
                "drafting profile '{provider_id}' is not an OpenAI-compatible provider"
            )));
        }
        let base_url = hearth_core::draft_profile_effective_url(profile)?.ok_or_else(|| {
            HearthError::Config(format!(
                "drafting profile '{provider_id}' requires base_url"
            ))
        })?;
        let model = profile
            .model
            .clone()
            .unwrap_or_else(|| "default".to_string());
        Self::with_http_builder(
            provider_id,
            base_url,
            model,
            profile.keychain_item.clone(),
            Duration::from_millis(timeout_ms.max(1)),
            secrets,
            network_log,
            builder,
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

    /// Resolves the effective `DraftSuggestionKind` for a request, preserving
    /// backward compatibility when `suggestion_kind` is omitted.
    pub fn effective_suggestion_kind(req: &DraftRequest) -> DraftSuggestionKind {
        if let Some(kind) = req.suggestion_kind {
            return kind;
        }
        if req
            .typed_prefix
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            DraftSuggestionKind::ContinuationGhost
        } else if req.prompt.trim().is_empty() {
            DraftSuggestionKind::InitialGhost
        } else {
            DraftSuggestionKind::Manual
        }
    }

    /// Returns the output token cap for a `DraftRequest`.
    pub fn max_tokens_for_request(req: &DraftRequest) -> u32 {
        match Self::effective_suggestion_kind(req) {
            DraftSuggestionKind::InitialGhost => INITIAL_GHOST_MAX_TOKENS,
            DraftSuggestionKind::ContinuationGhost => CONTINUATION_GHOST_MAX_TOKENS,
            DraftSuggestionKind::Manual => PROMPTED_DRAFT_MAX_TOKENS,
        }
    }

    fn build_chat_completions_request(&self, req: &DraftRequest) -> ChatCompletionsRequest<'_> {
        self.build_chat_completions_request_with_overrides(req, ChatRequestOverrides::default())
    }

    fn build_chat_completions_request_with_overrides(
        &self,
        req: &DraftRequest,
        overrides: ChatRequestOverrides,
    ) -> ChatCompletionsRequest<'_> {
        let effective_kind = Self::effective_suggestion_kind(req);
        let max_tokens = overrides
            .max_tokens
            .unwrap_or_else(|| Self::max_tokens_for_request(req));
        // Suppress hidden reasoning tokens on local/LAN OpenAI-compatible servers (e.g. Qwen4/Gufo)
        // for ghost suggestions; omit on cloud profiles because non-reasoning cloud models
        // (e.g. gpt-4o) reject `reasoning_effort` with HTTP 400.
        let reasoning_effort = if !overrides.omit_reasoning_effort
            && !self.privacy_badge.is_cloud
            && matches!(
                effective_kind,
                DraftSuggestionKind::InitialGhost | DraftSuggestionKind::ContinuationGhost
            ) {
            Some("none")
        } else {
            None
        };
        let stop =
            if !overrides.omit_stop && effective_kind == DraftSuggestionKind::ContinuationGhost {
                Some(CONTINUATION_STOP_SEQUENCES)
            } else {
                None
            };

        ChatCompletionsRequest {
            model: &self.model,
            messages: Self::build_chat_messages(req),
            temperature: self.temperature,
            max_tokens,
            stream: false,
            reasoning_effort,
            stop,
        }
    }

    /// Builds the OpenAI chat messages array for a `DraftRequest`.
    pub fn build_chat_messages(req: &DraftRequest) -> Vec<ChatMessage> {
        let effective_kind = Self::effective_suggestion_kind(req);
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
            DraftReplyMode::Compose => (
                "New email",
                "Action: New email. Draft a concise, natural email for the recipient(s) in To and Cc \
                 matching the subject and context. If To is not yet specified, avoid inventing a \
                 specific recipient name.",
                "Draft a concise, natural email for the recipient(s) in To and Cc for human review.",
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

        let system_prompt = match effective_kind {
            DraftSuggestionKind::ContinuationGhost => format!(
                "You provide inline email autocomplete suggestions for human review only (never sent automatically). \
                 {mode_instruction}{category_instruction} \
                 {voice_instruction} \
                 {tone_instruction} \
                 Continue directly from the exact end of the user's current draft at {CURSOR_MARKER}. \
                 Write only 1 short phrase or 1-2 sentences that naturally continue the text. \
                 NEVER repeat any text already written before {CURSOR_MARKER}. \
                 Start your output with {CURSOR_MARKER} followed immediately by the exact continuation characters \
                 (preserving any needed leading space): \
                 e.g. 'par{CURSOR_MARKER}' -> '{CURSOR_MARKER}tial delivery.', \
                 'works{CURSOR_MARKER}' -> '{CURSOR_MARKER} for me.', \
                 'tonight {CURSOR_MARKER}' -> '{CURSOR_MARKER}after 8 PM.'. \
                 Output ONLY that anchored continuation. \
                 Do not include a Subject: line, email headers, markdown code fences, {DRAFT_START_MARKER}, or any preamble."
            ),
            DraftSuggestionKind::InitialGhost => format!(
                "You draft email replies and forwarding notes for human review only (never sent automatically). \
                 {mode_instruction}{category_instruction} \
                 {voice_instruction} \
                 {tone_instruction} \
                 Keep the reply very brief: 2–4 short sentences max (~40–75 words). \
                 Output ONLY the plain email body text ready to insert directly into the compose editor. \
                 Do not include a Subject: line, email headers, markdown code fences, or any preamble like 'Here is a draft:'."
            ),
            DraftSuggestionKind::Manual => format!(
                "You draft email replies and forwarding notes for human review only (never sent automatically). \
                 {mode_instruction}{category_instruction} \
                 {voice_instruction} \
                 {tone_instruction} \
                 Output ONLY the plain email body text ready to insert directly into the compose editor. \
                 Do not include a Subject: line, email headers, markdown code fences, or any preamble like 'Here is a draft:'."
            ),
        };

        let mut meta_lines = vec![format!("Action: {action_label}")];
        if let Some(cat) = category {
            meta_lines.push(format!("Category: {cat}"));
        }
        if let Some(sender) = self_address {
            meta_lines.push(format!("From: {sender}"));
        }
        if !to_list.is_empty() {
            meta_lines.push(format!("To: {}", to_list.join(", ")));
        } else if matches!(req.reply_mode, DraftReplyMode::Forward | DraftReplyMode::Compose) {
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
                DraftReplyMode::Reply | DraftReplyMode::ReplyAll | DraftReplyMode::Compose => {
                    "Thread context:"
                }
            };
            sections.push(format!("{ctx_heading}\n{trimmed_ctx}"));
        }

        if effective_kind == DraftSuggestionKind::ContinuationGhost {
            let tail = truncate_typed_prefix_tail(
                req.typed_prefix.as_deref().unwrap_or(""),
                MAX_TYPED_PREFIX_CHARS,
            );
            sections.push(format!(
                "Current draft (continue immediately after {CURSOR_MARKER}):\n{DRAFT_START_MARKER}\n{tail}{CURSOR_MARKER}"
            ));
            let instr = req.prompt.trim();
            let instructions_body = if instr.is_empty() {
                "Continue the user's draft directly from <<<CURSOR>>> with 1 short phrase or 1-2 natural sentences. Do not repeat anything before <<<CURSOR>>>."
            } else {
                instr
            };
            sections.push(format!("Instructions:\n{instructions_body}"));
        } else {
            let instr = req.prompt.trim();
            let instructions_body = if instr.is_empty() {
                default_instruction
            } else {
                instr
            };
            sections.push(format!("Instructions:\n{instructions_body}"));
        }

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
            if self.privacy_badge.is_cloud {
                return Err(HearthError::SecretStore(format!(
                    "cloud drafting profile '{}' (host '{}') requires an API key before any mail text can leave this device",
                    self.provider_id, self.privacy_badge.host
                )));
            }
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

    #[allow(clippy::too_many_arguments)]
    async fn send_chat_completions_once(
        &self,
        url: &str,
        path: &str,
        token: Option<&str>,
        payload: &ChatCompletionsRequest<'_>,
        effective_kind: DraftSuggestionKind,
        typed_prefix: &str,
        truncate_at_paragraph_break: bool,
    ) -> Result<ChatAttemptOutcome> {
        let body_bytes = serde_json::to_vec(payload)
            .map_err(|e| HearthError::Serialization(format!("failed to serialize draft request: {e}")))?;
        let bytes_sent = body_bytes.len() as u64;

        let mut builder = self
            .client
            .post(url)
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
                    path,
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
                path,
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
                    path,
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
            let log_msg = format!("HTTP {} from drafting endpoint", status.as_u16());
            self.network_log.record(build_draft_network_log_entry(
                &self.provider_id,
                "POST",
                &self.privacy_badge.host,
                path,
                Some(status.as_u16()),
                bytes_sent,
                bytes_received,
                duration_ms,
                true,
                Some(log_msg),
            ))?;
            let detail = extract_safe_openai_error_detail(&resp_bytes);
            return Ok(ChatAttemptOutcome::HttpError {
                status: status.as_u16(),
                detail,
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
                    path,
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

        let draft_text = extract_draft_text(
            &parsed,
            effective_kind,
            typed_prefix,
            truncate_at_paragraph_break,
        );
        let Some(body_text) = draft_text else {
            let reasoning_exhausted = response_exhausted_reasoning_budget(&parsed);
            let err_msg = if reasoning_exhausted {
                "OpenAI response contained empty suggestion (model spent max_tokens on reasoning)"
                    .to_string()
            } else {
                "OpenAI response contained no draft choices".to_string()
            };
            self.network_log.record(build_draft_network_log_entry(
                &self.provider_id,
                "POST",
                &self.privacy_badge.host,
                path,
                Some(status.as_u16()),
                bytes_sent,
                bytes_received,
                duration_ms,
                true,
                Some(err_msg),
            ))?;
            return Ok(ChatAttemptOutcome::EmptySuggestion {
                reasoning_exhausted,
            });
        };

        self.network_log.record(build_draft_network_log_entry(
            &self.provider_id,
            "POST",
            &self.privacy_badge.host,
            path,
            Some(status.as_u16()),
            bytes_sent,
            bytes_received,
            duration_ms,
            true,
            None,
        ))?;

        Ok(ChatAttemptOutcome::Success {
            body_text,
            latency_ms: duration_ms,
        })
    }

    /// Executes a review-only chat completion (e.g. thread summarization) through the same
    /// HTTP client, Keychain auth, redirect guard, and `NetworkLogSink` used by drafting.
    pub async fn complete_chat(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> Result<(String, u64)> {
        let token = self.resolve_bearer_token()?;
        let (url, path) = self.endpoint_url_and_path("chat/completions")?;
        let messages = vec![
            ChatMessage {
                role: "system".to_string(),
                content: system_prompt.to_string(),
            },
            ChatMessage {
                role: "user".to_string(),
                content: user_prompt.to_string(),
            },
        ];
        let payload = ChatCompletionsRequest {
            model: &self.model,
            messages: messages.clone(),
            temperature: 0.2,
            max_tokens,
            stream: false,
            reasoning_effort: None,
            stop: None,
        };
        let outcome = self
            .send_chat_completions_once(
                &url,
                &path,
                token.as_deref(),
                &payload,
                DraftSuggestionKind::Manual,
                "",
                false,
            )
            .await?;

        let final_outcome = match outcome {
            ChatAttemptOutcome::EmptySuggestion {
                reasoning_exhausted: true,
            } => {
                let retry_payload = ChatCompletionsRequest {
                    model: &self.model,
                    messages,
                    temperature: 0.2,
                    max_tokens: max_tokens.saturating_mul(2).max(1024),
                    stream: false,
                    reasoning_effort: None,
                    stop: None,
                };
                self.send_chat_completions_once(
                    &url,
                    &path,
                    token.as_deref(),
                    &retry_payload,
                    DraftSuggestionKind::Manual,
                    "",
                    false,
                )
                .await?
            }
            other => other,
        };

        match final_outcome {
            ChatAttemptOutcome::Success {
                body_text,
                latency_ms,
            } => Ok((body_text, latency_ms)),
            ChatAttemptOutcome::HttpError { status, detail } => Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: format!(
                    "HTTP {status}: {}",
                    detail.unwrap_or_else(|| "request failed".to_string())
                ),
            }),
            ChatAttemptOutcome::EmptySuggestion { .. } => Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: "AI provider returned an empty summary response".to_string(),
            }),
        }
    }
}

#[async_trait]
impl DraftProvider for OpenAiCompatibleDraftProvider {
    fn id(&self) -> &str {
        &self.provider_id
    }

    async fn draft(&self, req: DraftRequest) -> Result<DraftResponse> {
        let effective_kind = Self::effective_suggestion_kind(&req);
        let has_prompt = !req.prompt.trim().is_empty();
        let has_ctx = req
            .thread_context
            .as_deref()
            .is_some_and(|c| !c.trim().is_empty());
        let has_typed = req
            .typed_prefix
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_subject = req
            .subject
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if !has_prompt
            && !has_ctx
            && !has_typed
            && !(effective_kind == DraftSuggestionKind::ContinuationGhost && has_subject)
        {
            return Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: "draft request requires prompt, thread_context, typed_prefix, or subject for continuation".to_string(),
            });
        }

        let token = self.resolve_bearer_token()?;
        let (url, path) = self.endpoint_url_and_path("chat/completions")?;
        let typed_prefix = req.typed_prefix.as_deref().unwrap_or("");
        let is_ghost = matches!(
            effective_kind,
            DraftSuggestionKind::InitialGhost | DraftSuggestionKind::ContinuationGhost
        );

        let initial_payload = self.build_chat_completions_request(&req);
        let sent_ghost_optional_fields =
            initial_payload.reasoning_effort.is_some() || initial_payload.stop.is_some();
        let sent_smaller_ghost_budget =
            sent_ghost_optional_fields || initial_payload.max_tokens < PROMPTED_DRAFT_MAX_TOKENS;

        let first_outcome = self
            .send_chat_completions_once(
                &url,
                &path,
                token.as_deref(),
                &initial_payload,
                effective_kind,
                typed_prefix,
                false,
            )
            .await?;

        let final_outcome = match first_outcome {
            ChatAttemptOutcome::Success { .. } => first_outcome,
            ChatAttemptOutcome::HttpError { status, .. }
                if is_ghost && matches!(status, 400 | 422) && sent_ghost_optional_fields =>
            {
                // Some OpenAI-compatible local/LAN servers reject `reasoning_effort: "none"`
                // or `stop` with HTTP 400/422. Retry once aligned with the manual (Ctrl+J)
                // request shape (no `reasoning_effort`, no `stop`, 512 max_tokens).
                let fallback_payload = self.build_chat_completions_request_with_overrides(
                    &req,
                    ChatRequestOverrides {
                        omit_reasoning_effort: true,
                        omit_stop: true,
                        max_tokens: Some(PROMPTED_DRAFT_MAX_TOKENS),
                    },
                );
                self.send_chat_completions_once(
                    &url,
                    &path,
                    token.as_deref(),
                    &fallback_payload,
                    effective_kind,
                    typed_prefix,
                    effective_kind == DraftSuggestionKind::ContinuationGhost,
                )
                .await?
            }
            ChatAttemptOutcome::EmptySuggestion { .. }
                if is_ghost && sent_smaller_ghost_budget =>
            {
                // Reasoning models served by endpoints that ignore `reasoning_effort: "none"`
                // can spend a small ghost `max_tokens` budget (60/240) on hidden reasoning
                // tokens, or `stop: ["\n\n"]` can stop on a leading blank line. Retry once
                // aligned with the manual (Ctrl+J) shape (`max_tokens: 512`, no `stop`).
                let fallback_payload = self.build_chat_completions_request_with_overrides(
                    &req,
                    ChatRequestOverrides {
                        omit_reasoning_effort: true,
                        omit_stop: true,
                        max_tokens: Some(PROMPTED_DRAFT_MAX_TOKENS),
                    },
                );
                self.send_chat_completions_once(
                    &url,
                    &path,
                    token.as_deref(),
                    &fallback_payload,
                    effective_kind,
                    typed_prefix,
                    effective_kind == DraftSuggestionKind::ContinuationGhost,
                )
                .await?
            }
            other => other,
        };

        match final_outcome {
            ChatAttemptOutcome::Success {
                body_text,
                latency_ms,
            } => Ok(DraftResponse {
                request_id: req.request_id,
                provider_id: self.provider_id.clone(),
                model: self.model.clone(),
                subject_suggestion: None,
                body_text,
                latency_ms,
                leaves_device: self.leaves_device(),
            }),
            ChatAttemptOutcome::HttpError { status, detail } => {
                let message = match detail {
                    Some(reason) => format!("HTTP {status} from drafting endpoint: {reason}"),
                    None => format!("HTTP {status} from drafting endpoint"),
                };
                Err(HearthError::Provider {
                    provider: self.provider_id.clone(),
                    message,
                })
            }
            ChatAttemptOutcome::EmptySuggestion {
                reasoning_exhausted,
            } => Err(HearthError::Provider {
                provider: self.provider_id.clone(),
                message: if reasoning_exhausted {
                    "OpenAI response contained empty suggestion (model spent max_tokens on reasoning)"
                        .to_string()
                } else {
                    "OpenAI response contained no draft choices".to_string()
                },
            }),
        }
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

pub(crate) fn normalize_base_url(raw: &str) -> Result<String> {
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

/// Returns the last `max_chars` Unicode scalar values of `raw`, preserving trailing whitespace verbatim.
pub fn truncate_typed_prefix_tail(raw: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    let total_chars = raw.chars().count();
    if total_chars <= max_chars {
        return raw;
    }
    let skip = total_chars - max_chars;
    match raw.char_indices().nth(skip) {
        Some((byte_idx, _)) => &raw[byte_idx..],
        None => "",
    }
}

fn strip_wrapping_code_fence_preserving_leading_space(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix("```") {
        if let Some(first_nl) = after_open.find('\n') {
            let inner = &after_open[first_nl + 1..];
            if let Some(without_close) = inner.trim_end().strip_suffix("```") {
                let without_nl = without_close.strip_suffix('\n').unwrap_or(without_close);
                let without_cr = without_nl.strip_suffix('\r').unwrap_or(without_nl);
                return without_cr.to_string();
            }
        }
    }
    raw.to_string()
}

fn strip_sentinel_markers(raw: &str) -> String {
    if let (Some(start_pos), Some(cursor_pos)) =
        (raw.find(DRAFT_START_MARKER), raw.rfind(CURSOR_MARKER))
    {
        if start_pos < cursor_pos {
            let after_cursor = &raw[cursor_pos + CURSOR_MARKER.len()..];
            if after_cursor.trim().is_empty() {
                return String::new();
            }
            return after_cursor
                .replace(DRAFT_START_MARKER, "")
                .replace(CURSOR_MARKER, "");
        }
    }

    let mut text = raw.to_string();
    let trimmed_start = text.trim_start();
    if let Some(after_start) = trimmed_start.strip_prefix(DRAFT_START_MARKER) {
        let after_nl = after_start
            .strip_prefix("\r\n")
            .or_else(|| after_start.strip_prefix('\n'))
            .unwrap_or(after_start);
        text = after_nl.to_string();
    } else if let Some(after_cursor) = trimmed_start.strip_prefix(CURSOR_MARKER) {
        // Anchored continuation output (e.g. "<<<CURSOR>>> for me."): drop stray leading
        // whitespace before the anchor while preserving exact spacing after it.
        text = after_cursor.to_string();
    }
    text.replace(DRAFT_START_MARKER, "")
        .replace(CURSOR_MARKER, "")
}

fn strip_longest_suffix_prefix_overlap<'a>(text: &'a str, prefix: &str, min_chars: usize) -> Option<&'a str> {
    let total_chars = prefix.chars().count();
    if total_chars < min_chars {
        return None;
    }
    for (idx, (byte_idx, _)) in prefix.char_indices().enumerate() {
        let remaining_chars = total_chars - idx;
        if remaining_chars < min_chars {
            break;
        }
        let suffix = &prefix[byte_idx..];
        if let Some(rest) = text.strip_prefix(suffix) {
            return Some(rest);
        }
    }
    None
}

fn strip_echoed_prefix<'a>(text: &'a str, typed_prefix: &str) -> &'a str {
    if typed_prefix.is_empty() || text.is_empty() {
        return text;
    }

    if let Some(rest) = text.strip_prefix(typed_prefix) {
        return rest;
    }

    let tail = truncate_typed_prefix_tail(typed_prefix, MAX_TYPED_PREFIX_CHARS);
    if let Some(rest) = text.strip_prefix(tail) {
        return rest;
    }

    let last_line = typed_prefix.rsplit('\n').next().unwrap_or("");
    if !last_line.is_empty() {
        if let Some(rest) = text.strip_prefix(last_line) {
            return rest;
        }
    }

    if let Some(rest) = strip_longest_suffix_prefix_overlap(text, tail, 4) {
        return rest;
    }

    // Handle cases where the model emitted leading newlines/spaces before echoing the prefix or last line.
    let trimmed = text.trim_start();
    if trimmed.len() < text.len() {
        if let Some(rest) = trimmed.strip_prefix(typed_prefix) {
            return rest;
        }
        if let Some(rest) = trimmed.strip_prefix(tail) {
            return rest;
        }
        if !last_line.is_empty()
            && (last_line.chars().count() >= 4 || text.starts_with('\n') || text.starts_with('\r'))
        {
            if let Some(rest) = trimmed.strip_prefix(last_line) {
                return rest;
            }
        }
    }

    text
}

/// Cleans inline continuation output while preserving necessary leading space,
/// collapsing duplicate whitespace at the cursor boundary, and stripping code fences,
/// sentinel markers, and echoed prefixes or suffix-prefix overlaps.
pub fn clean_continuation_output(raw: &str, typed_prefix: &str) -> String {
    let unfenced = strip_wrapping_code_fence_preserving_leading_space(raw);
    let no_markers = strip_sentinel_markers(&unfenced);
    let mut rest = strip_echoed_prefix(&no_markers, typed_prefix);

    if typed_prefix.is_empty() {
        let mut trimmed = rest.trim();
        if let Some(first_nl) = trimmed.find('\n') {
            let first_line = trimmed[..first_nl].trim();
            if first_line
                .get(.."subject:".len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("subject:"))
            {
                trimmed = trimmed[first_nl + 1..].trim_start();
            }
        }
        return trimmed.trim_end().to_string();
    }

    // If the prefix already ends with whitespace, drop duplicate leading horizontal whitespace
    // (and duplicate leading newlines when already at a paragraph break).
    if typed_prefix.ends_with([' ', '\t']) {
        rest = rest.trim_start_matches([' ', '\t']);
        return rest.trim_end().to_string();
    }
    if typed_prefix.ends_with(['\n', '\r']) {
        if typed_prefix.ends_with("\n\n") || typed_prefix.ends_with("\r\n\r\n") {
            return rest.trim().to_string();
        }
        return rest.trim_start_matches([' ', '\t']).trim_end().to_string();
    }

    // Prefix ends with non-whitespace: preserve at most one leading space if model emitted one.
    if rest.starts_with([' ', '\t']) {
        let after_spaces = rest.trim_start_matches([' ', '\t']).trim_end();
        if after_spaces.is_empty() {
            String::new()
        } else {
            format!(" {after_spaces}")
        }
    } else {
        rest.trim_end().to_string()
    }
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
        if first_line
            .get(.."subject:".len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("subject:"))
        {
            text = text[first_nl + 1..].trim_start();
        }
    }

    text.trim().to_string()
}

fn strip_leading_think_blocks(raw: &str) -> Option<&str> {
    let mut current = raw;
    loop {
        let trimmed = current.trim_start();
        let lower = trimmed.to_ascii_lowercase();
        if !lower.starts_with("<think>") {
            return Some(current);
        }
        let close_idx = lower.find("</think>")?;
        let after = &trimmed[close_idx + "</think>".len()..];
        let after_nl = after
            .strip_prefix("\r\n")
            .or_else(|| after.strip_prefix('\n'))
            .unwrap_or(after);
        current = after_nl;
    }
}

fn response_exhausted_reasoning_budget(parsed: &ChatCompletionsResponse) -> bool {
    let Some(choice) = parsed.choices.first() else {
        return false;
    };
    let has_reasoning_field = choice.message.as_ref().is_some_and(|m| {
        m.reasoning
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || m.reasoning_content
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    });
    let has_unclosed_think = choice
        .message
        .as_ref()
        .and_then(|m| m.content.as_deref())
        .or(choice.text.as_deref())
        .is_some_and(|raw| strip_leading_think_blocks(raw).is_none());
    let truncated_by_length = choice
        .finish_reason
        .as_deref()
        .is_some_and(|r| r.eq_ignore_ascii_case("length"));
    has_reasoning_field || has_unclosed_think || truncated_by_length
}

pub(crate) fn extract_safe_openai_error_detail(resp_bytes: &[u8]) -> Option<String> {
    let parsed: OpenAiErrorEnvelope = serde_json::from_slice(resp_bytes).ok()?;
    let raw = parsed.error?.message?;
    let collapsed = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    let max_chars = 140;
    if trimmed.chars().count() <= max_chars {
        Some(trimmed.to_string())
    } else {
        let cutoff = trimmed
            .char_indices()
            .nth(max_chars)
            .map(|(i, _)| i)
            .unwrap_or(trimmed.len());
        Some(format!("{}…", trimmed[..cutoff].trim_end()))
    }
}

fn truncate_continuation_at_paragraph_break(text: &str, typed_prefix: &str) -> String {
    // Drop leading blank lines if the model began with `\n\n` when `stop` was omitted,
    // then stop at the first paragraph break after content begins.
    let mut candidate = text.trim_start_matches(['\r', '\n']);
    let normalized_break = candidate
        .find("\n\n")
        .or_else(|| candidate.find("\r\n\r\n"));
    if let Some(idx) = normalized_break {
        candidate = &candidate[..idx];
    }
    if typed_prefix.ends_with([' ', '\t']) {
        candidate = candidate.trim_start_matches([' ', '\t']);
    }
    candidate.trim_end().to_string()
}

pub(crate) fn clean_raw_draft_text(
    raw: &str,
    kind: DraftSuggestionKind,
    typed_prefix: &str,
    truncate_at_paragraph_break: bool,
) -> Option<String> {
    let without_think = strip_leading_think_blocks(raw)?;
    let mut cleaned = match kind {
        DraftSuggestionKind::ContinuationGhost => {
            clean_continuation_output(without_think, typed_prefix)
        }
        DraftSuggestionKind::InitialGhost | DraftSuggestionKind::Manual => {
            clean_draft_output(without_think)
        }
    };
    if truncate_at_paragraph_break && kind == DraftSuggestionKind::ContinuationGhost {
        cleaned = truncate_continuation_at_paragraph_break(&cleaned, typed_prefix);
    }
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn extract_draft_text(
    parsed: &ChatCompletionsResponse,
    kind: DraftSuggestionKind,
    typed_prefix: &str,
    truncate_at_paragraph_break: bool,
) -> Option<String> {
    let choice = parsed.choices.first()?;
    let raw = choice
        .message
        .as_ref()
        .and_then(|m| m.content.as_deref())
        .or(choice.text.as_deref())?;
    clean_raw_draft_text(raw, kind, typed_prefix, truncate_at_paragraph_break)
}

pub(crate) fn summarize_reqwest_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "connection failed".to_string()
    } else {
        "HTTP transport error".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network_log::InMemoryNetworkLogSink;
    use hearth_core::InMemorySecretStore;

    fn test_provider(base_url: &str) -> OpenAiCompatibleDraftProvider {
        OpenAiCompatibleDraftProvider::new(
            "test",
            base_url,
            "qwen4-35b-q4",
            None,
            Duration::from_secs(5),
            Arc::new(InMemorySecretStore::new()),
            Arc::new(InMemoryNetworkLogSink::default()),
        )
        .expect("build test provider")
    }

    #[test]
    fn effective_kind_and_token_caps_resolve_correctly() {
        let manual_explicit = DraftRequest {
            prompt: String::new(),
            suggestion_kind: Some(DraftSuggestionKind::Manual),
            ..DraftRequest::default()
        };
        assert_eq!(
            OpenAiCompatibleDraftProvider::effective_suggestion_kind(&manual_explicit),
            DraftSuggestionKind::Manual
        );
        assert_eq!(
            OpenAiCompatibleDraftProvider::max_tokens_for_request(&manual_explicit),
            512
        );

        let initial_inferred = DraftRequest {
            prompt: String::new(),
            thread_context: Some("Hello".to_string()),
            ..DraftRequest::default()
        };
        assert_eq!(
            OpenAiCompatibleDraftProvider::effective_suggestion_kind(&initial_inferred),
            DraftSuggestionKind::InitialGhost
        );
        assert_eq!(
            OpenAiCompatibleDraftProvider::max_tokens_for_request(&initial_inferred),
            240
        );

        let cont_inferred = DraftRequest {
            typed_prefix: Some("Thanks ".to_string()),
            ..DraftRequest::default()
        };
        assert_eq!(
            OpenAiCompatibleDraftProvider::effective_suggestion_kind(&cont_inferred),
            DraftSuggestionKind::ContinuationGhost
        );
        assert_eq!(
            OpenAiCompatibleDraftProvider::max_tokens_for_request(&cont_inferred),
            60
        );

        let manual_inferred = DraftRequest {
            prompt: "Write a detailed follow-up".to_string(),
            ..DraftRequest::default()
        };
        assert_eq!(
            OpenAiCompatibleDraftProvider::effective_suggestion_kind(&manual_inferred),
            DraftSuggestionKind::Manual
        );
        assert_eq!(
            OpenAiCompatibleDraftProvider::max_tokens_for_request(&manual_inferred),
            512
        );
    }

    #[test]
    fn truncate_typed_prefix_tail_is_utf8_safe_and_preserves_trailing_whitespace() {
        let prefix = format!("{}héllo 🌍   ", "a".repeat(1_005));
        let tail = truncate_typed_prefix_tail(&prefix, MAX_TYPED_PREFIX_CHARS);
        assert_eq!(tail.chars().count(), 1_000);
        assert!(tail.ends_with("héllo 🌍   "));

        let short = "Thanks for sending ";
        assert_eq!(truncate_typed_prefix_tail(short, 1_000), short);
    }

    #[test]
    fn clean_continuation_output_handles_spacing_echoes_and_markers() {
        // Preserves single leading space when prefix does not end with whitespace.
        assert_eq!(
            clean_continuation_output(" for sending the deck.", "Thanks"),
            " for sending the deck."
        );
        assert_eq!(
            clean_continuation_output("   for sending the deck.  ", "Thanks"),
            " for sending the deck."
        );

        // Collapses duplicate leading space when prefix already ends with whitespace.
        assert_eq!(
            clean_continuation_output("  for sending the deck. ", "Thanks "),
            "for sending the deck."
        );

        // Completes mid-word without inserting space.
        assert_eq!(
            clean_continuation_output("ks for sending.", "Than"),
            "ks for sending."
        );

        // Strips echoed full prefix and last-line match.
        assert_eq!(
            clean_continuation_output("Thanks for sending the Q3 deck.", "Thanks"),
            " for sending the Q3 deck."
        );
        assert_eq!(
            clean_continuation_output("Ok, sounds good.", "Hi Alice,\n\nOk"),
            ", sounds good."
        );

        // Strips trailing suffix-prefix overlap (>= 4 chars).
        assert_eq!(
            clean_continuation_output("sending the report.", "Thanks for send"),
            "ing the report."
        );
        assert_eq!(
            clean_continuation_output("me a copy tomorrow.", "Hi,\nSend me a"),
            " copy tomorrow."
        );

        // Strips wrapping code fences and sentinel markers while keeping leading space.
        assert_eq!(
            clean_continuation_output(
                "```text\n<<<DRAFT_START>>>\nHi Alice, thanks<<<CURSOR>>> for the update.\n```",
                "Hi Alice, thanks"
            ),
            " for the update."
        );
        assert_eq!(
            clean_continuation_output("<<<CURSOR>>> for the update.<<<CURSOR>>>", "Thanks"),
            " for the update."
        );
        // Anchored continuation outputs (including stray leading newline before <<<CURSOR>>>).
        assert_eq!(
            clean_continuation_output("\n<<<CURSOR>>> for me.", "Tuesday works"),
            " for me."
        );
        assert_eq!(
            clean_continuation_output("<<<CURSOR>>>tial delivery.", "Log the par"),
            "tial delivery."
        );
        assert_eq!(
            clean_continuation_output("<<<CURSOR>>>after 8 PM.", "Let's deploy tonight "),
            "after 8 PM."
        );

        // Empty prefix (ComposeModal with subject only) trims leading whitespace and Subject header.
        assert_eq!(
            clean_continuation_output("  Subject: Q3 Sync\n\nHi team, let's meet tomorrow.  ", ""),
            "Hi team, let's meet tomorrow."
        );

        // Prompt echo with <<<DRAFT_START>>>...<<<CURSOR>>> and nothing after cursor returns empty.
        assert_eq!(
            clean_continuation_output("<<<DRAFT_START>>>\nHi Alice, thanks<<<CURSOR>>>   ", "Hi Alice, thanks"),
            ""
        );
    }

    #[test]
    fn cleaning_is_utf8_safe_across_byte_8_and_multibyte_overlaps() {
        // Multi-byte UTF-8 chars crossing byte offset 8 ("subject:".len()) must never panic.
        for sample in [
            "Hi 🎉🎉\nSounds good!",
            "Thanks—\nLet's proceed tomorrow.",
            "你好世界\n明天见。",
            "Hi, “a”\nWorks for me.",
        ] {
            assert_eq!(clean_draft_output(sample), sample);
            assert_eq!(clean_continuation_output(sample, ""), sample);
        }

        // Multi-byte UTF-8 suffix-prefix overlap (>= 4 Unicode chars).
        assert_eq!(
            clean_continuation_output("café ☕ works great.", "Thanks, café ☕"),
            " works great."
        );
        assert_eq!(
            clean_continuation_output("明天见，祝好！", "好的，明天见，"),
            "祝好！"
        );
    }

    #[test]
    fn reasoning_effort_and_stop_sequences_gate_by_locality_and_kind() {
        let local = test_provider("http://127.0.0.1:11434/v1");
        let lan = test_provider("http://192.168.1.50:8080/v1");
        let cloud = test_provider("https://api.openai.com/v1");

        let initial_req = DraftRequest {
            request_id: "r-init".to_string(),
            account_id: "a1".to_string(),
            thread_context: Some("Can we meet Tuesday?".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::InitialGhost),
            ..DraftRequest::default()
        };
        let cont_req = DraftRequest {
            request_id: "r-cont".to_string(),
            account_id: "a1".to_string(),
            reply_mode: DraftReplyMode::Compose,
            subject: Some("Project update".to_string()),
            typed_prefix: Some("Thanks ".to_string()),
            suggestion_kind: Some(DraftSuggestionKind::ContinuationGhost),
            ..DraftRequest::default()
        };
        let manual_req = DraftRequest {
            request_id: "r-manual".to_string(),
            account_id: "a1".to_string(),
            prompt: "Write a detailed response".to_string(),
            suggestion_kind: Some(DraftSuggestionKind::Manual),
            ..DraftRequest::default()
        };

        // Local & LAN ghost requests get reasoning_effort: "none".
        for provider in [&local, &lan] {
            let init_json = serde_json::to_value(provider.build_chat_completions_request(&initial_req)).unwrap();
            assert_eq!(init_json["max_tokens"], 240);
            assert_eq!(init_json["reasoning_effort"], "none");
            assert!(init_json.get("stop").is_none());

            let cont_json = serde_json::to_value(provider.build_chat_completions_request(&cont_req)).unwrap();
            assert_eq!(cont_json["max_tokens"], 60);
            assert_eq!(cont_json["reasoning_effort"], "none");
            assert_eq!(cont_json["stop"], serde_json::json!(["\n\n"]));

            let manual_json = serde_json::to_value(provider.build_chat_completions_request(&manual_req)).unwrap();
            assert_eq!(manual_json["max_tokens"], 512);
            assert!(manual_json.get("reasoning_effort").is_none());
            assert!(manual_json.get("stop").is_none());
        }

        // Cloud requests NEVER send reasoning_effort, while ContinuationGhost still sends stop: ["\n\n"].
        let cloud_init = serde_json::to_value(cloud.build_chat_completions_request(&initial_req)).unwrap();
        assert_eq!(cloud_init["max_tokens"], 240);
        assert!(cloud_init.get("reasoning_effort").is_none());
        assert!(cloud_init.get("stop").is_none());

        let cloud_cont = serde_json::to_value(cloud.build_chat_completions_request(&cont_req)).unwrap();
        assert_eq!(cloud_cont["max_tokens"], 60);
        assert!(cloud_cont.get("reasoning_effort").is_none());
        assert_eq!(cloud_cont["stop"], serde_json::json!(["\n\n"]));

        let cloud_manual = serde_json::to_value(cloud.build_chat_completions_request(&manual_req)).unwrap();
        assert_eq!(cloud_manual["max_tokens"], 512);
        assert!(cloud_manual.get("reasoning_effort").is_none());
    }
}
