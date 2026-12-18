use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    offline_privacy_badge, AppConfig, DraftProfileKind, DraftProvider, DraftRequest, DraftResponse,
    DraftSuggestionKind, HealthStatus, HearthError, PrivacyBadge, ProviderHealth, Result,
    SecretStore,
};

use crate::anthropic::AnthropicDraftProvider;
use crate::network_log::NetworkLogSink;
use crate::provider::{OffDraftProvider, OpenAiCompatibleDraftProvider};
use crate::summarize::{
    build_summary_user_prompt, parse_summary_output, ThreadSummaryRequest, ThreadSummaryResponse,
    SUMMARY_SYSTEM_PROMPT,
};

/// Approval hook consulted before falling back from a local/LAN drafting profile
/// to an external cloud drafting profile (`ask_before_cloud_fallback`).
#[async_trait]
pub trait CloudFallbackApprover: Send + Sync {
    async fn approve_cloud_fallback(
        &self,
        from_profile: &str,
        to_profile: &str,
        badge: &PrivacyBadge,
    ) -> Result<bool>;
}

/// Default conservative approver: denies implicit cloud fallback until explicitly approved.
#[derive(Debug, Default, Clone)]
pub struct DenyCloudFallbackApprover;

#[async_trait]
impl CloudFallbackApprover for DenyCloudFallbackApprover {
    async fn approve_cloud_fallback(
        &self,
        _from_profile: &str,
        _to_profile: &str,
        _badge: &PrivacyBadge,
    ) -> Result<bool> {
        Ok(false)
    }
}

/// Approver that allows cloud fallback (e.g. after user confirmation in UI/tests).
#[derive(Debug, Default, Clone)]
pub struct AllowCloudFallbackApprover;

#[async_trait]
impl CloudFallbackApprover for AllowCloudFallbackApprover {
    async fn approve_cloud_fallback(
        &self,
        _from_profile: &str,
        _to_profile: &str,
        _badge: &PrivacyBadge,
    ) -> Result<bool> {
        Ok(true)
    }
}

enum SummaryBackend {
    OpenAi(Arc<OpenAiCompatibleDraftProvider>),
    Anthropic(Arc<AnthropicDraftProvider>),
}

impl SummaryBackend {
    fn model(&self) -> &str {
        match self {
            SummaryBackend::OpenAi(p) => p.model(),
            SummaryBackend::Anthropic(p) => p.model(),
        }
    }

    async fn complete_chat(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> Result<(String, u64)> {
        match self {
            SummaryBackend::OpenAi(p) => p.complete_chat(system_prompt, user_prompt, max_tokens).await,
            SummaryBackend::Anthropic(p) => {
                p.complete_chat(system_prompt, user_prompt, max_tokens).await
            }
        }
    }
}

struct RouterEntry {
    provider: Arc<dyn DraftProvider>,
    summary: Option<SummaryBackend>,
    badge: PrivacyBadge,
    keychain_item: Option<String>,
    is_off: bool,
}

/// Routes AI drafting requests across configured profiles with ordered fallback,
/// timeout enforcement, `local_only_mode`, `ask_before_cloud_fallback`, and no-key cloud guards.
pub struct DraftRouter {
    active_id: String,
    fallback_ids: Vec<String>,
    local_only_mode: bool,
    ask_before_cloud_fallback: bool,
    secrets: Arc<dyn SecretStore>,
    providers: BTreeMap<String, RouterEntry>,
    cloud_approver: Arc<dyn CloudFallbackApprover>,
}

impl DraftRouter {
    pub fn from_config(
        config: &AppConfig,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> Result<Self> {
        Self::from_config_with_approver(
            config,
            secrets,
            network_log,
            Arc::new(DenyCloudFallbackApprover),
        )
    }

    pub fn from_config_with_approver(
        config: &AppConfig,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        cloud_approver: Arc<dyn CloudFallbackApprover>,
    ) -> Result<Self> {
        Self::from_config_with_builder(
            config,
            secrets,
            network_log,
            cloud_approver,
            reqwest::Client::builder,
        )
    }

    pub fn from_config_with_builder<F>(
        config: &AppConfig,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        cloud_approver: Arc<dyn CloudFallbackApprover>,
        mut make_builder: F,
    ) -> Result<Self>
    where
        F: FnMut() -> reqwest::ClientBuilder,
    {
        let mut providers = BTreeMap::new();

        for (id, profile) in &config.drafting.profiles {
            let entry = match profile.kind {
                DraftProfileKind::Off => RouterEntry {
                    provider: Arc::new(OffDraftProvider::new()),
                    summary: None,
                    badge: offline_privacy_badge(),
                    keychain_item: None,
                    is_off: true,
                },
                DraftProfileKind::OpenaiCompatible
                | DraftProfileKind::Openai
                | DraftProfileKind::Gemini => {
                    let provider = Arc::new(
                        OpenAiCompatibleDraftProvider::from_profile_with_http_builder(
                            id.clone(),
                            profile,
                            config.drafting.timeout_ms,
                            Arc::clone(&secrets),
                            Arc::clone(&network_log),
                            make_builder(),
                        )?,
                    );
                    let badge = provider.privacy_badge().clone();
                    let keychain_item = profile
                        .keychain_item
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    RouterEntry {
                        provider: Arc::clone(&provider) as Arc<dyn DraftProvider>,
                        summary: Some(SummaryBackend::OpenAi(provider)),
                        badge,
                        keychain_item,
                        is_off: false,
                    }
                }
                DraftProfileKind::Anthropic => {
                    let provider = Arc::new(
                        AnthropicDraftProvider::from_profile_with_http_builder(
                            id.clone(),
                            profile,
                            config.drafting.timeout_ms,
                            Arc::clone(&secrets),
                            Arc::clone(&network_log),
                            make_builder(),
                        )?,
                    );
                    let badge = provider.privacy_badge().clone();
                    let keychain_item = profile
                        .keychain_item
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    RouterEntry {
                        provider: Arc::clone(&provider) as Arc<dyn DraftProvider>,
                        summary: Some(SummaryBackend::Anthropic(provider)),
                        badge,
                        keychain_item,
                        is_off: false,
                    }
                }
            };
            providers.insert(id.clone(), entry);
        }

        if !providers.contains_key(&config.drafting.active) {
            return Err(HearthError::Config(format!(
                "drafting.active '{}' not found in drafting.profiles",
                config.drafting.active
            )));
        }

        for fb in &config.drafting.fallback {
            if !providers.contains_key(fb) {
                return Err(HearthError::Config(format!(
                    "drafting.fallback '{}' not found in drafting.profiles",
                    fb
                )));
            }
        }

        Ok(Self {
            active_id: config.drafting.active.clone(),
            fallback_ids: config.drafting.fallback.clone(),
            local_only_mode: config.privacy.local_only_mode,
            ask_before_cloud_fallback: config.drafting.ask_before_cloud_fallback
                || config.privacy.ask_before_cloud_fallback,
            secrets,
            providers,
            cloud_approver,
        })
    }

    pub fn with_cloud_approver(mut self, approver: Arc<dyn CloudFallbackApprover>) -> Self {
        self.cloud_approver = approver;
        self
    }

    pub fn active_profile_id(&self) -> &str {
        &self.active_id
    }

    pub fn fallback_profile_ids(&self) -> &[String] {
        &self.fallback_ids
    }

    pub fn profile_privacy_badge(&self, profile_id: &str) -> Option<&PrivacyBadge> {
        self.providers.get(profile_id).map(|entry| &entry.badge)
    }

    fn entry_missing_cloud_key(&self, entry: &RouterEntry) -> bool {
        if !entry.badge.is_cloud {
            return false;
        }
        let Some(item) = entry.keychain_item.as_deref() else {
            return true;
        };
        match self.secrets.get_secret(item) {
            Ok(Some(secret)) => secret.trim().is_empty(),
            _ => true,
        }
    }

    pub async fn health_for(&self, profile_id: &str) -> Result<ProviderHealth> {
        let entry = self.providers.get(profile_id).ok_or_else(|| {
            HearthError::NotFound(format!("drafting profile '{profile_id}' not found"))
        })?;
        if self.local_only_mode && entry.badge.is_cloud {
            return Err(HearthError::ApprovalRequired(format!(
                "cloud drafting profile '{profile_id}' is blocked by privacy.local_only_mode"
            )));
        }
        if self.entry_missing_cloud_key(entry) {
            return Ok(ProviderHealth {
                provider_id: profile_id.to_string(),
                status: HealthStatus::Unavailable,
                latency_ms: Some(0),
                message: Some(format!(
                    "cloud drafting profile '{profile_id}' (host '{}') requires an API key before connecting",
                    entry.badge.host
                )),
                checked_at: Utc::now(),
            });
        }
        entry.provider.health().await
    }

    pub async fn draft_with_profile(
        &self,
        profile_id: &str,
        req: DraftRequest,
    ) -> Result<DraftResponse> {
        let entry = self.providers.get(profile_id).ok_or_else(|| {
            HearthError::NotFound(format!("drafting profile '{profile_id}' not found"))
        })?;
        if self.local_only_mode && entry.badge.is_cloud {
            return Err(HearthError::ApprovalRequired(format!(
                "cloud drafting profile '{profile_id}' is blocked by privacy.local_only_mode"
            )));
        }
        if self.entry_missing_cloud_key(entry) {
            return Err(HearthError::SecretStore(format!(
                "cloud drafting profile '{profile_id}' (host '{}') requires an API key before any mail text can leave this device",
                entry.badge.host
            )));
        }
        entry.provider.draft(req).await
    }

    /// Generates a structured thread TL;DR, key points, action items, and review-only
    /// quick replies using the configured drafting profile chain and privacy guards.
    pub async fn summarize_thread(
        &self,
        req: &ThreadSummaryRequest,
    ) -> Result<ThreadSummaryResponse> {
        let active_entry = self.providers.get(&self.active_id).ok_or_else(|| {
            HearthError::Config(format!(
                "drafting.active '{}' not found in drafting.profiles",
                self.active_id
            ))
        })?;
        let active_is_cloud = active_entry.badge.is_cloud;
        let user_prompt = build_summary_user_prompt(req);
        let chain = self.ordered_chain();
        let mut last_error: Option<HearthError> = None;

        for (idx, profile_id) in chain.iter().enumerate() {
            let entry = &self.providers[profile_id];

            if entry.is_off {
                if idx == 0 {
                    last_error = Some(HearthError::Unsupported(
                        "AI drafting is set to 'off'. Enable a local or network AI profile in Settings -> AI to summarize threads."
                            .to_string(),
                    ));
                }
                continue;
            }

            if self.local_only_mode && entry.badge.is_cloud {
                last_error = Some(HearthError::ApprovalRequired(format!(
                    "cloud AI profile '{profile_id}' is blocked by privacy.local_only_mode"
                )));
                continue;
            }

            if self.entry_missing_cloud_key(entry) {
                last_error = Some(HearthError::SecretStore(format!(
                    "cloud AI profile '{profile_id}' (host '{}') requires an API key before any mail text can leave this device",
                    entry.badge.host
                )));
                continue;
            }

            if idx > 0 && !active_is_cloud && entry.badge.is_cloud && self.ask_before_cloud_fallback
            {
                let approved = self
                    .cloud_approver
                    .approve_cloud_fallback(&self.active_id, profile_id, &entry.badge)
                    .await?;
                if !approved {
                    last_error = Some(HearthError::ApprovalRequired(format!(
                        "cloud fallback from '{}' to '{}' ({}) requires user approval",
                        self.active_id, profile_id, entry.badge.label
                    )));
                    continue;
                }
            }

            let Some(summary_backend) = &entry.summary else {
                continue;
            };

            match summary_backend
                .complete_chat(SUMMARY_SYSTEM_PROMPT, &user_prompt, 512)
                .await
            {
                Ok((raw_text, latency_ms)) => {
                    let parsed = parse_summary_output(&raw_text);
                    return Ok(ThreadSummaryResponse {
                        thread_id: req.thread_id.clone(),
                        summary: parsed.summary,
                        key_points: parsed.key_points,
                        action_items: parsed.action_items,
                        quick_replies: parsed.quick_replies,
                        provider_id: profile_id.clone(),
                        model: summary_backend.model().to_string(),
                        latency_ms,
                        leaves_device: entry.badge.leaves_device,
                        privacy_badge: entry.badge.clone(),
                        cached: false,
                    });
                }
                Err(err) => {
                    last_error = Some(err);
                }
            }
        }

        Err(last_error.unwrap_or_else(|| HearthError::Provider {
            provider: self.active_id.clone(),
            message: "no AI profiles succeeded for thread summary".to_string(),
        }))
    }

    fn ordered_chain(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut chain = Vec::new();
        if seen.insert(self.active_id.clone()) {
            chain.push(self.active_id.clone());
        }
        for fb in &self.fallback_ids {
            if seen.insert(fb.clone()) {
                chain.push(fb.clone());
            }
        }
        chain
    }
}

#[async_trait]
impl DraftProvider for DraftRouter {
    fn id(&self) -> &str {
        &self.active_id
    }

    async fn draft(&self, req: DraftRequest) -> Result<DraftResponse> {
        let active_entry = self.providers.get(&self.active_id).ok_or_else(|| {
            HearthError::Config(format!(
                "drafting.active '{}' not found in drafting.profiles",
                self.active_id
            ))
        })?;
        let active_is_cloud = active_entry.badge.is_cloud;
        let is_ghost_request = matches!(
            OpenAiCompatibleDraftProvider::effective_suggestion_kind(&req),
            DraftSuggestionKind::InitialGhost | DraftSuggestionKind::ContinuationGhost
        );

        let chain = self.ordered_chain();
        let mut last_error: Option<HearthError> = None;

        for (idx, profile_id) in chain.iter().enumerate() {
            let entry = &self.providers[profile_id];

            if idx > 0 && entry.is_off {
                continue;
            }

            if self.local_only_mode && entry.badge.is_cloud {
                last_error = Some(HearthError::ApprovalRequired(format!(
                    "cloud drafting profile '{profile_id}' is blocked by privacy.local_only_mode"
                )));
                continue;
            }

            // Automatic ghost-text suggestions never silently fall back to an external cloud host.
            if idx > 0 && entry.badge.is_cloud && is_ghost_request {
                last_error = Some(HearthError::ApprovalRequired(format!(
                    "automatic ghost-text suggestions do not fall back to external cloud profile '{profile_id}' ({})",
                    entry.badge.label
                )));
                continue;
            }

            if self.entry_missing_cloud_key(entry) {
                last_error = Some(HearthError::SecretStore(format!(
                    "cloud drafting profile '{profile_id}' (host '{}') requires an API key before any mail text can leave this device",
                    entry.badge.host
                )));
                continue;
            }

            if idx > 0 && !active_is_cloud && entry.badge.is_cloud && self.ask_before_cloud_fallback
            {
                let approved = self
                    .cloud_approver
                    .approve_cloud_fallback(&self.active_id, profile_id, &entry.badge)
                    .await?;
                if !approved {
                    last_error = Some(HearthError::ApprovalRequired(format!(
                        "cloud fallback from '{}' to '{}' ({}) requires user approval",
                        self.active_id, profile_id, entry.badge.label
                    )));
                    continue;
                }
            }

            match entry.provider.draft(req.clone()).await {
                Ok(resp) => return Ok(resp),
                Err(err) => {
                    last_error = Some(err);
                }
            }
        }

        Err(last_error.unwrap_or_else(|| {
            HearthError::Provider {
                provider: self.active_id.clone(),
                message: "no drafting profiles succeeded".to_string(),
            }
        }))
    }

    async fn health(&self) -> Result<ProviderHealth> {
        self.health_for(&self.active_id).await
    }

    fn leaves_device(&self) -> bool {
        self.providers
            .get(&self.active_id)
            .map(|entry| entry.provider.leaves_device())
            .unwrap_or(false)
    }
}
