use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use hearth_core::{
    classifier_profile_privacy_badge, validate_config, AppConfig, ClassifierProfileKind, Database,
    DecisionAttachment, DecisionProvider, DecisionRequest, DecisionResponse, DecisionTaskKind,
    HealthStatus, HearthError, PrivacyBadge, ProviderHealth, Result as CoreResult, SecretStore,
    ThreadDecisionSignals,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::batch_engine::{CorrectionExample, SmartRuleSpec};
use crate::error::{ClassifyError, ClassifyResult};
use crate::http::{with_call_context, ClassifyCallContext};
use crate::network_log::{DatabaseNetworkLogSink, NetworkLogSink};
use crate::providers::{build_provider, DEFAULT_JEV_KEYCHAIN_ITEM};
use crate::rule_config::{
    category_id_for_slug, gmail_category_label_to_tab, normalize_category_slug,
    normalize_top_level_tab, normalize_updates_sub_label, CAT_NOTIFICATIONS, CAT_PRIMARY, CAT_SPAM,
    CAT_UPDATES, FALLBACK_MODEL_LABELS, UPDATES_SUB_LABELS,
};
use crate::rules::{
    build_model_input, evaluate_fallback_tab_rules, evaluate_needs_reply,
    evaluate_updates_sub_label_rules, resolve_gmail_category_for_input, ClassificationMode,
    ClassificationSource, RuleEvalOptions, RuleInput, SenderRuleSpec,
};

/// Context passed to `CloudFallbackApprover` when falling back from a non-cloud
/// active profile to a cloud fallback profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloudFallbackPrompt {
    pub active_profile_id: String,
    pub fallback_profile_id: String,
    pub host: String,
    pub privacy_badge: PrivacyBadge,
    pub request_id: String,
}

/// Callback consulted before falling back from a non-cloud active profile to a cloud profile
/// when `ask_before_cloud_fallback == true`.
#[async_trait]
pub trait CloudFallbackApprover: Send + Sync {
    async fn approve_cloud_fallback(&self, prompt: &CloudFallbackPrompt) -> bool;
}

/// Default `CloudFallbackApprover` that always denies cloud fallback.
#[derive(Debug, Default, Clone, Copy)]
pub struct DenyCloudFallbackApprover;

#[async_trait]
impl CloudFallbackApprover for DenyCloudFallbackApprover {
    async fn approve_cloud_fallback(&self, _prompt: &CloudFallbackPrompt) -> bool {
        false
    }
}

/// `CloudFallbackApprover` that always approves cloud fallback (primarily for tests).
#[derive(Debug, Default, Clone, Copy)]
pub struct AllowCloudFallbackApprover;

#[async_trait]
impl CloudFallbackApprover for AllowCloudFallbackApprover {
    async fn approve_cloud_fallback(&self, _prompt: &CloudFallbackPrompt) -> bool {
        true
    }
}

/// Closure-backed `CloudFallbackApprover` for tests and lightweight integrations.
pub struct FnCloudFallbackApprover<F>
where
    F: Fn(&CloudFallbackPrompt) -> bool + Send + Sync,
{
    func: F,
}

impl<F> FnCloudFallbackApprover<F>
where
    F: Fn(&CloudFallbackPrompt) -> bool + Send + Sync,
{
    pub fn new(func: F) -> Self {
        Self { func }
    }
}

#[async_trait]
impl<F> CloudFallbackApprover for FnCloudFallbackApprover<F>
where
    F: Fn(&CloudFallbackPrompt) -> bool + Send + Sync,
{
    async fn approve_cloud_fallback(&self, prompt: &CloudFallbackPrompt) -> bool {
        (self.func)(prompt)
    }
}

/// Options for [`ClassifierRouter::classify_thread`].
#[derive(Debug, Clone, PartialEq)]
pub struct ClassifyThreadOptions {
    /// Per-account classification mode (`GmailCategories` vs `LocalFallback`).
    pub mode: ClassificationMode,
    /// Optional provider label IDs from the LATEST message in the thread.
    /// Used first in `GmailCategories` mode when a multi-message thread carries multiple
    /// `CATEGORY_*` labels across messages.
    pub latest_message_label_ids: Option<Vec<String>>,
    /// Optional pre-resolved Gmail category tab slug (`primary`, `social`, `promotions`,
    /// `updates`, `forums`) or `CATEGORY_*` label ID (e.g. from `Database::resolve_gmail_category_for_thread`).
    pub resolved_gmail_category: Option<String>,
    /// Optional user-defined natural-language Smart Rules evaluated in the same single pass.
    pub smart_rules: Vec<SmartRuleSpec>,
    /// Optional recent user manual corrections prepended for in-context personalization.
    pub recent_corrections: Vec<CorrectionExample>,
    /// Optional multimodal attachments (images/PDFs) forwarded when provider supports them.
    pub attachments: Vec<DecisionAttachment>,
    /// When `true` and the active provider supports multi-question decisions (`gemini_decision`
    /// or `jev`), run single-pass multi-signal enrichment (`urgency`, `phishing_risk`,
    /// `has_deadline`, `smart_rules`, and bulk-guarded `needs_reply`) even when the top-level
    /// tab is already known locally.
    pub enrich_signals: bool,
}

impl Default for ClassifyThreadOptions {
    fn default() -> Self {
        Self {
            mode: ClassificationMode::LocalFallback,
            latest_message_label_ids: None,
            resolved_gmail_category: None,
            smart_rules: Vec::new(),
            recent_corrections: Vec::new(),
            attachments: Vec::new(),
            enrich_signals: false,
        }
    }
}

/// Full pipeline result from [`ClassifierRouter::classify_thread`] and
/// [`ClassifierRouter::classify_with_rules`].
///
/// - Top-level tab (`category` / `category_id` / `source`): one of the 5 tabs
///   (`primary`, `social`, `promotions`, `updates`, `forums`) or `spam`.
/// - Updates sub-label (`sub_category` / `sub_category_id` / `sub_source`): populated ONLY
///   when `category == "updates"`, strictly one of `receipts`, `shipping`, `security`, `notifications`.
/// - Cross-category Needs Reply flag (`needs_reply` / `needs_reply_source`): runs on every
///   inbox thread in every tab without replacing `category`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThreadClassificationResult {
    /// Canonical assigned top-level tab slug (`primary`, `social`, `promotions`, `updates`, `forums`, or `spam`).
    pub category: String,
    /// Canonical database top-level category ID (`cat-<slug>`).
    pub category_id: String,
    /// How the top-level tab was decided (`gmail_spam`, `gmail_category`, `sender_rule`, `rule`, `model`, `fallback`).
    pub source: ClassificationSource,
    /// Updates sub-label slug (`receipts`, `shipping`, `security`, `notifications`) when `category == "updates"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category: Option<String>,
    /// Updates sub-label DB category ID (`cat-<sub_category>`) when `category == "updates"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category_id: Option<String>,
    /// Provenance of `sub_category` (`sender_rule`, `rule`, `model`, `fallback`), or `None` outside `updates`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_source: Option<ClassificationSource>,
    /// Cross-category Needs Reply flag (runs on every inbox thread in every tab; always `false` for `spam`).
    #[serde(default)]
    pub needs_reply: bool,
    /// Provenance of `needs_reply` (`sender_rule`, `rule`, `bulk_guard`, or `None`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_reply_source: Option<ClassificationSource>,
    /// Machine-readable reason for the `needs_reply` evaluation.
    #[serde(default)]
    pub needs_reply_reason: String,
    /// Matched `sender_rules.id` for `sub_category`, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_matched_rule_id: Option<String>,
    /// Matched `sender_rules.id` for `needs_reply`, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_reply_matched_rule_id: Option<String>,
    pub confidence: f64,
    pub provider_id: String,
    pub matched_rule_id: Option<String>,
    pub reason: String,
    pub called_model: bool,
    pub leaves_device: bool,
    pub model_outcome: Option<ClassificationOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_signals: Option<ThreadDecisionSignals>,
}

/// Result of classifying a `DecisionRequest` through `ClassifierRouter`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClassificationOutcome {
    pub response: DecisionResponse,
    /// `None` (leave email unsorted) whenever `response.confidence < min_confidence`
    /// or `response.label` is `None`.
    pub assigned_category: Option<String>,
    pub privacy_badge: PrivacyBadge,
    pub used_fallback: bool,
    pub attempted_profiles: Vec<String>,
}

/// Result of running `[classifier.compare]` across `primary` and `secondary` profiles.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompareReport {
    pub request_id: String,
    pub primary_profile_id: String,
    pub secondary_profile_id: String,
    pub primary_response: DecisionResponse,
    pub secondary_response: DecisionResponse,
    pub primary_outcome: ClassificationOutcome,
    pub secondary_outcome: ClassificationOutcome,
    pub agreed: bool,
    pub primary_latency_ms: u64,
    pub secondary_latency_ms: u64,
    /// `secondary_latency_ms as i64 - primary_latency_ms as i64`
    pub latency_delta_ms: i64,
}

/// Structured comparison telemetry event (contains zero email body text or secrets).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompareTelemetry {
    pub request_id: String,
    pub primary_profile_id: String,
    pub secondary_profile_id: String,
    pub primary_label: Option<String>,
    pub secondary_label: Option<String>,
    pub primary_confidence: f64,
    pub secondary_confidence: f64,
    pub agreed: bool,
    pub primary_latency_ms: u64,
    pub secondary_latency_ms: u64,
    pub latency_delta_ms: i64,
    pub recorded_at: DateTime<Utc>,
}

pub trait CompareTelemetrySink: Send + Sync {
    fn record(&self, event: CompareTelemetry);
}

#[derive(Debug, Default, Clone)]
pub struct InMemoryCompareTelemetrySink {
    events: Arc<Mutex<Vec<CompareTelemetry>>>,
}

impl InMemoryCompareTelemetrySink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn events(&self) -> Vec<CompareTelemetry> {
        self.events
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

impl CompareTelemetrySink for InMemoryCompareTelemetrySink {
    fn record(&self, event: CompareTelemetry) {
        if let Ok(mut guard) = self.events.lock() {
            guard.push(event);
        }
    }
}

/// Detailed result returned by `ClassifierRouter::test_connection_detailed`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConnectionTestReport {
    pub health: ProviderHealth,
    pub sample_response: Option<DecisionResponse>,
}

pub(crate) struct RegisteredProfile {
    pub(crate) kind: ClassifierProfileKind,
    pub(crate) badge: PrivacyBadge,
    pub(crate) keychain_item: Option<String>,
    pub(crate) provider: Arc<dyn DecisionProvider>,
}

/// Orchestrates `DecisionProvider` profiles with timeouts, fallbacks,
/// `local_only_mode`, `ask_before_cloud_fallback`, `min_confidence`, and compare mode.
pub struct ClassifierRouter {
    pub(crate) config: AppConfig,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    cloud_approver: Arc<dyn CloudFallbackApprover>,
    compare_sink: Option<Arc<dyn CompareTelemetrySink>>,
    profiles: HashMap<String, RegisteredProfile>,
}

impl ClassifierRouter {
    pub fn new(
        config: AppConfig,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> ClassifyResult<Self> {
        Self::with_client(config, secret_store, network_log, crate::http::build_client(Client::builder())?)
    }

    pub fn from_database(
        config: AppConfig,
        secret_store: Arc<dyn SecretStore>,
        db: Database,
    ) -> ClassifyResult<Self> {
        let sink: Arc<dyn NetworkLogSink> = Arc::new(DatabaseNetworkLogSink::new(db));
        Self::new(config, secret_store, sink)
    }

    fn with_client(
        config: AppConfig,
        secret_store: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        client: Client,
    ) -> ClassifyResult<Self> {
        validate_config(&config)?;
        let mut profiles = HashMap::new();
        for (profile_id, profile) in &config.classifier.profiles {
            let badge = classifier_profile_privacy_badge(profile)?;
            let provider = build_provider(
                profile_id,
                profile,
                Arc::clone(&secret_store),
                Arc::clone(&network_log),
                client.clone(),
            )?;
            let keychain_item = profile
                .keychain_item
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| match profile.kind {
                    ClassifierProfileKind::Jev => Some(DEFAULT_JEV_KEYCHAIN_ITEM.to_string()),
                    ClassifierProfileKind::GeminiDecision => {
                        Some(crate::providers::DEFAULT_GEMINI_KEYCHAIN_ITEM.to_string())
                    }
                    ClassifierProfileKind::OpenaiDecision => {
                        Some(crate::providers::DEFAULT_OPENAI_KEYCHAIN_ITEM.to_string())
                    }
                    _ => None,
                });
            profiles.insert(
                profile_id.clone(),
                RegisteredProfile {
                    kind: profile.kind,
                    badge,
                    keychain_item,
                    provider,
                },
            );
        }

        Ok(Self {
            config,
            secret_store,
            network_log,
            cloud_approver: Arc::new(DenyCloudFallbackApprover),
            compare_sink: None,
            profiles,
        })
    }

    pub fn with_cloud_fallback_approver(
        mut self,
        approver: Arc<dyn CloudFallbackApprover>,
    ) -> Self {
        self.cloud_approver = approver;
        self
    }

    pub fn with_compare_telemetry_sink(mut self, sink: Arc<dyn CompareTelemetrySink>) -> Self {
        self.compare_sink = Some(sink);
        self
    }

    pub fn with_http_builder(self, builder: reqwest::ClientBuilder) -> ClassifyResult<Self> {
        let client = crate::http::build_client(builder)?;
        let mut rebuilt = Self::with_client(
            self.config,
            self.secret_store,
            self.network_log,
            client,
        )?;
        rebuilt.cloud_approver = self.cloud_approver;
        rebuilt.compare_sink = self.compare_sink;
        Ok(rebuilt)
    }

    pub fn config(&self) -> &AppConfig {
        &self.config
    }

    pub fn is_compare_enabled(&self) -> bool {
        self.config
            .classifier
            .compare
            .as_ref()
            .is_some_and(|c| c.enabled)
    }

    pub fn privacy_badge_for_profile(&self, profile_id: &str) -> ClassifyResult<PrivacyBadge> {
        self.get_profile(profile_id).map(|p| p.badge.clone())
    }

    /// Runs the complete two-mode classification pipeline (GitHub issue #112):
    ///
    /// - **`ClassificationMode::GmailCategories` (Gmail categories-on)**:
    ///   - `SPAM` -> `spam` (`gmail_spam`), zero model calls.
    ///   - Top-level tab comes directly from the thread's stored Gmail `CATEGORY_*` label
    ///     (latest message wins; falls back to `primary` with source `fallback` if none).
    ///     ZERO classifier rules and ZERO classifier model calls run for top-level tabs!
    ///   - Cross-category `needs_reply` flag runs deterministically on EVERY inbox thread in
    ///     EVERY tab (bulk guard, zero model calls).
    ///   - Inside `updates` ONLY: runs the Updates sub-label pipeline restricted strictly to
    ///     `["receipts", "shipping", "security", "notifications"]` (`sender_rule` -> Security ->
    ///     Shipping -> Receipts -> deterministic Notifications -> model -> `notifications` fallback).
    ///   - ZERO classifier model calls ever occur for `primary`, `social`, `promotions`, or `forums`.
    ///
    /// - **`ClassificationMode::LocalFallback` (non-Gmail IMAP or Gmail with categories off)**:
    ///   - Maps into the 5 top-level tabs (`primary`, `social`, `promotions`, `updates`, `forums`),
    ///     remapping `newsletters` -> `promotions`, mailing lists -> `forums`, and security/
    ///     shipping/receipts/trading/automated -> `updates`.
    ///   - Splits `updates` into the same 4 sub-labels (`receipts`, `shipping`, `security`, `notifications`).
    ///   - Evaluates cross-category `needs_reply` deterministically on EVERY inbox thread in EVERY tab.
    pub async fn classify_thread(
        &self,
        input: &RuleInput,
        sender_rules: &[SenderRuleSpec],
        options: ClassifyThreadOptions,
        context: Option<Value>,
    ) -> ClassifyResult<ThreadClassificationResult> {
        let rule_opts = RuleEvalOptions::default();

        // 0. Provider/Gmail Spam always wins with zero model calls and `needs_reply = false`.
        if input.has_label("SPAM") {
            return Ok(ThreadClassificationResult {
                category: CAT_SPAM.to_string(),
                category_id: category_id_for_slug(CAT_SPAM),
                source: ClassificationSource::GmailSpam,
                sub_category: None,
                sub_category_id: None,
                sub_source: None,
                needs_reply: false,
                needs_reply_source: None,
                needs_reply_reason: "needs_reply:spam_excluded".to_string(),
                sub_matched_rule_id: None,
                needs_reply_matched_rule_id: None,
                confidence: 1.0,
                provider_id: "gmail-spam".to_string(),
                matched_rule_id: None,
                reason: "gmail_spam".to_string(),
                called_model: false,
                leaves_device: false,
                model_outcome: None,
                decision_signals: None,
            });
        }

        match options.mode {
            ClassificationMode::GmailCategories => {
                // 1. Top-level tab strictly from Gmail CATEGORY_* labels (latest message wins).
                let gmail_tab = options
                    .resolved_gmail_category
                    .as_deref()
                    .and_then(|raw| {
                        gmail_category_label_to_tab(raw).or_else(|| normalize_top_level_tab(raw))
                    })
                    .or_else(|| {
                        resolve_gmail_category_for_input(
                            options.latest_message_label_ids.as_deref(),
                            &input.label_ids,
                        )
                    });

                let (tab_slug, tab_source, tab_reason, tab_conf, tab_provider) = match gmail_tab {
                    Some(tab) => (
                        tab,
                        ClassificationSource::GmailCategory,
                        format!("gmail_category:{tab}"),
                        1.0,
                        "gmail-category",
                    ),
                    None => (
                        CAT_PRIMARY,
                        ClassificationSource::Fallback,
                        "gmail_category:missing_fallback_primary".to_string(),
                        0.0,
                        "gmail-category-fallback",
                    ),
                };

                // 2. Cross-category Needs Reply flag runs on EVERY inbox thread in EVERY tab (0 model calls).
                let nr = evaluate_needs_reply(input, sender_rules, rule_opts);

                // 3. Outside `updates`: if Smart Rules or explicit signal enrichment are requested
                //    on a multi-question provider, enrich in a single pass while keeping Gmail's tab!
                if tab_slug != CAT_UPDATES {
                    if options.enrich_signals || !options.smart_rules.is_empty() {
                        if let Some(enriched) = self
                            .try_single_email_multi_pass(
                                input,
                                sender_rules,
                                Some((tab_slug, tab_source, None, &tab_reason)),
                                None,
                                &nr,
                                &options.smart_rules,
                                &options.recent_corrections,
                                &options.attachments,
                                context.as_ref(),
                            )
                            .await
                        {
                            return Ok(enriched);
                        }
                    }
                    return Ok(ThreadClassificationResult {
                        category: tab_slug.to_string(),
                        category_id: category_id_for_slug(tab_slug),
                        source: tab_source,
                        sub_category: None,
                        sub_category_id: None,
                        sub_source: None,
                        needs_reply: nr.needs_reply,
                        needs_reply_source: if nr.needs_reply { nr.source } else { None },
                        needs_reply_reason: nr.reason,
                        sub_matched_rule_id: None,
                        needs_reply_matched_rule_id: nr.matched_rule_id.clone(),
                        confidence: tab_conf,
                        provider_id: tab_provider.to_string(),
                        matched_rule_id: nr.matched_rule_id,
                        reason: tab_reason,
                        called_model: false,
                        leaves_device: false,
                        model_outcome: None,
                        decision_signals: None,
                    });
                }

                // 4. Inside `updates` ONLY: prefer single-pass multi-question evaluation when
                //    a multi-question provider is active and multi-signal/Smart Rules/Gemini Decision
                //    capabilities are engaged.
                let local_sub = evaluate_updates_sub_label_rules(input, sender_rules);
                let active_is_gemini_decision = self
                    .get_profile(&self.config.classifier.active)
                    .is_ok_and(|p| p.kind == ClassifierProfileKind::GeminiDecision);
                let wants_multi_pass = options.enrich_signals
                    || !options.smart_rules.is_empty()
                    || !options.recent_corrections.is_empty()
                    || !options.attachments.is_empty()
                    || active_is_gemini_decision;
                if wants_multi_pass
                    && (local_sub.is_none()
                        || options.enrich_signals
                        || !options.smart_rules.is_empty())
                {
                    let fixed_sub_tuple = local_sub.as_ref().map(|d| {
                        (
                            d.category.as_str(),
                            d.source,
                            d.matched_rule_id.clone(),
                            d.reason.as_str(),
                        )
                    });
                    if let Some(enriched) = self
                        .try_single_email_multi_pass(
                            input,
                            sender_rules,
                            Some((CAT_UPDATES, tab_source, None, &tab_reason)),
                            fixed_sub_tuple,
                            &nr,
                            &options.smart_rules,
                            &options.recent_corrections,
                            &options.attachments,
                            context.as_ref(),
                        )
                        .await
                    {
                        return Ok(enriched);
                    }
                }

                let sub = self
                    .classify_updates_sub_label(input, sender_rules, context)
                    .await?;
                let matched = sub
                    .matched_rule_id
                    .clone()
                    .or_else(|| nr.matched_rule_id.clone());

                Ok(ThreadClassificationResult {
                    category: CAT_UPDATES.to_string(),
                    category_id: category_id_for_slug(CAT_UPDATES),
                    source: tab_source,
                    sub_category: Some(sub.sub_category.clone()),
                    sub_category_id: Some(category_id_for_slug(&sub.sub_category)),
                    sub_source: Some(sub.source),
                    needs_reply: nr.needs_reply,
                    needs_reply_source: if nr.needs_reply { nr.source } else { None },
                    needs_reply_reason: nr.reason,
                    sub_matched_rule_id: sub.matched_rule_id,
                    needs_reply_matched_rule_id: nr.matched_rule_id,
                    confidence: sub.confidence,
                    provider_id: sub.provider_id,
                    matched_rule_id: matched,
                    reason: format!("{tab_reason};{}", sub.reason),
                    called_model: sub.called_model,
                    leaves_device: sub.leaves_device,
                    model_outcome: sub.model_outcome,
                    decision_signals: None,
                })
            }

            ClassificationMode::LocalFallback => {
                // 1. Deterministic 5-tab fallback rules.
                if let Some(dec) = evaluate_fallback_tab_rules(input, sender_rules) {
                    if dec.tab == CAT_SPAM {
                        return Ok(ThreadClassificationResult {
                            category: CAT_SPAM.to_string(),
                            category_id: category_id_for_slug(CAT_SPAM),
                            source: dec.source,
                            sub_category: None,
                            sub_category_id: None,
                            sub_source: None,
                            needs_reply: false,
                            needs_reply_source: None,
                            needs_reply_reason: "needs_reply:spam_excluded".to_string(),
                            sub_matched_rule_id: None,
                            needs_reply_matched_rule_id: None,
                            confidence: 1.0,
                            provider_id: if dec.source == ClassificationSource::GmailSpam {
                                "gmail-spam".to_string()
                            } else {
                                "rules".to_string()
                            },
                            matched_rule_id: dec.matched_rule_id,
                            reason: dec.reason,
                            called_model: false,
                            leaves_device: false,
                            model_outcome: None,
                            decision_signals: None,
                        });
                    }

                    let nr = evaluate_needs_reply(input, sender_rules, rule_opts);

                    if dec.tab != CAT_UPDATES {
                        if options.enrich_signals || !options.smart_rules.is_empty() {
                            if let Some(enriched) = self
                                .try_single_email_multi_pass(
                                    input,
                                    sender_rules,
                                    Some((
                                        dec.tab.as_str(),
                                        dec.source,
                                        dec.matched_rule_id.clone(),
                                        dec.reason.as_str(),
                                    )),
                                    None,
                                    &nr,
                                    &options.smart_rules,
                                    &options.recent_corrections,
                                    &options.attachments,
                                    context.as_ref(),
                                )
                                .await
                            {
                                return Ok(enriched);
                            }
                        }
                        let matched = dec
                            .matched_rule_id
                            .clone()
                            .or_else(|| nr.matched_rule_id.clone());
                        return Ok(ThreadClassificationResult {
                            category: dec.tab,
                            category_id: dec.tab_id,
                            source: dec.source,
                            sub_category: None,
                            sub_category_id: None,
                            sub_source: None,
                            needs_reply: nr.needs_reply,
                            needs_reply_source: if nr.needs_reply { nr.source } else { None },
                            needs_reply_reason: nr.reason,
                            sub_matched_rule_id: None,
                            needs_reply_matched_rule_id: nr.matched_rule_id,
                            confidence: 1.0,
                            provider_id: "rules".to_string(),
                            matched_rule_id: matched,
                            reason: dec.reason,
                            called_model: false,
                            leaves_device: false,
                            model_outcome: None,
                            decision_signals: None,
                        });
                    }

                    // Tab is `updates`: if sub-label was already decided by rule/correction, return immediately
                    // (unless Smart Rules / explicit multi-signal enrichment are requested).
                    if let Some(sub_slug) = dec.sub_category {
                        let sub_matched = if dec.sub_source == Some(ClassificationSource::SenderRule)
                        {
                            dec.matched_rule_id.clone()
                        } else {
                            None
                        };
                        if options.enrich_signals || !options.smart_rules.is_empty() {
                            if let Some(enriched) = self
                                .try_single_email_multi_pass(
                                    input,
                                    sender_rules,
                                    Some((
                                        CAT_UPDATES,
                                        dec.source,
                                        dec.matched_rule_id.clone(),
                                        dec.reason.as_str(),
                                    )),
                                    Some((
                                        sub_slug.as_str(),
                                        dec.sub_source.unwrap_or(dec.source),
                                        sub_matched.clone(),
                                        dec.reason.as_str(),
                                    )),
                                    &nr,
                                    &options.smart_rules,
                                    &options.recent_corrections,
                                    &options.attachments,
                                    context.as_ref(),
                                )
                                .await
                            {
                                return Ok(enriched);
                            }
                        }
                        let matched = dec
                            .matched_rule_id
                            .clone()
                            .or_else(|| nr.matched_rule_id.clone());
                        return Ok(ThreadClassificationResult {
                            category: CAT_UPDATES.to_string(),
                            category_id: category_id_for_slug(CAT_UPDATES),
                            source: dec.source,
                            sub_category: Some(sub_slug.clone()),
                            sub_category_id: Some(category_id_for_slug(&sub_slug)),
                            sub_source: dec.sub_source,
                            needs_reply: nr.needs_reply,
                            needs_reply_source: if nr.needs_reply { nr.source } else { None },
                            needs_reply_reason: nr.reason,
                            sub_matched_rule_id: sub_matched,
                            needs_reply_matched_rule_id: nr.matched_rule_id,
                            confidence: 1.0,
                            provider_id: "rules".to_string(),
                            matched_rule_id: matched,
                            reason: dec.reason,
                            called_model: false,
                            leaves_device: false,
                            model_outcome: None,
                            decision_signals: None,
                        });
                    }

                    // Tab is `updates` (e.g., sender rule targeting `updates`) without sub-label yet.
                    let sub = self
                        .classify_updates_sub_label(input, sender_rules, context)
                        .await?;
                    let matched = dec
                        .matched_rule_id
                        .clone()
                        .or_else(|| sub.matched_rule_id.clone())
                        .or_else(|| nr.matched_rule_id.clone());
                    return Ok(ThreadClassificationResult {
                        category: CAT_UPDATES.to_string(),
                        category_id: category_id_for_slug(CAT_UPDATES),
                        source: dec.source,
                        sub_category: Some(sub.sub_category.clone()),
                        sub_category_id: Some(category_id_for_slug(&sub.sub_category)),
                        sub_source: Some(sub.source),
                        needs_reply: nr.needs_reply,
                        needs_reply_source: if nr.needs_reply { nr.source } else { None },
                        needs_reply_reason: nr.reason,
                        sub_matched_rule_id: sub.matched_rule_id,
                        needs_reply_matched_rule_id: nr.matched_rule_id,
                        confidence: sub.confidence,
                        provider_id: sub.provider_id,
                        matched_rule_id: matched,
                        reason: format!("{};{}", dec.reason, sub.reason),
                        called_model: sub.called_model,
                        leaves_device: sub.leaves_device,
                        model_outcome: sub.model_outcome,
                        decision_signals: None,
                    });
                }

                // 2. Undecided human/ambiguous thread in fallback mode.
                let nr = evaluate_needs_reply(input, sender_rules, rule_opts);

                let active_id = self.config.classifier.active.clone();
                let active_profile = self.get_profile(&active_id)?;

                if active_profile.kind == ClassifierProfileKind::Off {
                    return Ok(primary_fallback(
                        "off",
                        "fallback:provider_off",
                        false,
                        false,
                        None,
                        nr,
                    ));
                }
                if self.config.privacy.local_only_mode && active_profile.badge.is_cloud {
                    return Ok(primary_fallback(
                        "local-only",
                        "fallback:local_only_mode",
                        false,
                        false,
                        None,
                        nr,
                    ));
                }

                // Prefer single-pass multi-question evaluation (tab + updates_sub + signals + smart_rules)
                // when active provider supports `decide_multi` (e.g. Gemini Decision 2 or Jev).
                if active_profile.provider.supports_multi_question()
                    && (options.enrich_signals
                        || !options.smart_rules.is_empty()
                        || !options.recent_corrections.is_empty()
                        || !options.attachments.is_empty()
                        || active_profile.kind == ClassifierProfileKind::GeminiDecision)
                {
                    if let Some(multi_res) = self
                        .try_single_email_multi_pass(
                            input,
                            sender_rules,
                            None,
                            None,
                            &nr,
                            &options.smart_rules,
                            &options.recent_corrections,
                            &options.attachments,
                            context.as_ref(),
                        )
                        .await
                    {
                        return Ok(multi_res);
                    }
                }

                let req = DecisionRequest {
                    request_id: Uuid::new_v4().to_string(),
                    task: DecisionTaskKind::Choice,
                    question: "Which inbox tab best matches this thread? Choose one of: primary, social, promotions, updates, forums, or spam (use 'spam' only for unsolicited bulk junk, phishing, scams, or spoofed senders).".to_string(),
                    input_text: build_model_input(input),
                    labels: FALLBACK_MODEL_LABELS
                        .iter()
                        .map(|s| (*s).to_string())
                        .collect(),
                    context: context.clone(),
                };

                let outcome = match self.classify(req).await {
                    Ok(outcome) => outcome,
                    Err(ClassifyError::LocalOnlyModeBlocked { .. }) => {
                        return Ok(primary_fallback(
                            "local-only",
                            "fallback:local_only_mode",
                            false,
                            false,
                            None,
                            nr,
                        ));
                    }
                    Err(ClassifyError::CloudApiKeyRequired { .. }) => {
                        return Ok(primary_fallback(
                            "no-api-key",
                            "fallback:cloud_api_key_missing",
                            false,
                            false,
                            None,
                            nr,
                        ));
                    }
                    Err(err) => return Err(err),
                };

                let leaves_device = outcome.response.leaves_device;
                let provider_id = outcome.response.provider_id.clone();
                let confidence = outcome.response.confidence;

                let Some(proposed_label) = outcome.assigned_category.clone() else {
                    return Ok(primary_fallback(
                        &provider_id,
                        "fallback:below_min_confidence",
                        true,
                        leaves_device,
                        Some(outcome),
                        nr,
                    ));
                };

                if normalize_category_slug(&proposed_label) == Some(CAT_SPAM) {
                    return Ok(ThreadClassificationResult {
                        category: CAT_SPAM.to_string(),
                        category_id: category_id_for_slug(CAT_SPAM),
                        source: ClassificationSource::Model,
                        sub_category: None,
                        sub_category_id: None,
                        sub_source: None,
                        needs_reply: false,
                        needs_reply_source: None,
                        needs_reply_reason: "needs_reply:spam_excluded".to_string(),
                        sub_matched_rule_id: None,
                        needs_reply_matched_rule_id: None,
                        confidence,
                        provider_id,
                        matched_rule_id: None,
                        reason: "model".to_string(),
                        called_model: true,
                        leaves_device,
                        model_outcome: Some(outcome),
                        decision_signals: None,
                    });
                }

                // Coerce into one of the 5 valid top-level tabs (if model returned an Updates
                // sub-label directly, map to `updates` + that sub-label; if retired/invalid, map safely).
                if let Some(direct_sub) = normalize_updates_sub_label(&proposed_label) {
                    return Ok(ThreadClassificationResult {
                        category: CAT_UPDATES.to_string(),
                        category_id: category_id_for_slug(CAT_UPDATES),
                        source: ClassificationSource::Model,
                        sub_category: Some(direct_sub.to_string()),
                        sub_category_id: Some(category_id_for_slug(direct_sub)),
                        sub_source: Some(ClassificationSource::Model),
                        needs_reply: nr.needs_reply,
                        needs_reply_source: if nr.needs_reply { nr.source } else { None },
                        needs_reply_reason: nr.reason,
                        sub_matched_rule_id: None,
                        needs_reply_matched_rule_id: nr.matched_rule_id.clone(),
                        confidence,
                        provider_id,
                        matched_rule_id: nr.matched_rule_id,
                        reason: "model".to_string(),
                        called_model: true,
                        leaves_device,
                        model_outcome: Some(outcome),
                        decision_signals: None,
                    });
                }

                let (final_tab, tab_source, tab_reason) =
                    match normalize_top_level_tab(&proposed_label) {
                        Some(tab) => (tab, ClassificationSource::Model, "model"),
                        None => (
                            CAT_PRIMARY,
                            ClassificationSource::Fallback,
                            "fallback:unrecognized_model_label",
                        ),
                    };

                if final_tab == CAT_UPDATES {
                    let sub = self
                        .classify_updates_sub_label(input, sender_rules, context)
                        .await?;
                    let matched = sub
                        .matched_rule_id
                        .clone()
                        .or_else(|| nr.matched_rule_id.clone());
                    return Ok(ThreadClassificationResult {
                        category: CAT_UPDATES.to_string(),
                        category_id: category_id_for_slug(CAT_UPDATES),
                        source: tab_source,
                        sub_category: Some(sub.sub_category.clone()),
                        sub_category_id: Some(category_id_for_slug(&sub.sub_category)),
                        sub_source: Some(sub.source),
                        needs_reply: nr.needs_reply,
                        needs_reply_source: if nr.needs_reply { nr.source } else { None },
                        needs_reply_reason: nr.reason,
                        sub_matched_rule_id: sub.matched_rule_id,
                        needs_reply_matched_rule_id: nr.matched_rule_id,
                        confidence,
                        provider_id,
                        matched_rule_id: matched,
                        reason: format!("{tab_reason};{}", sub.reason),
                        called_model: true,
                        leaves_device: leaves_device || sub.leaves_device,
                        model_outcome: sub.model_outcome.or(Some(outcome)),
                        decision_signals: None,
                    });
                }

                Ok(ThreadClassificationResult {
                    category: final_tab.to_string(),
                    category_id: category_id_for_slug(final_tab),
                    source: tab_source,
                    sub_category: None,
                    sub_category_id: None,
                    sub_source: None,
                    needs_reply: nr.needs_reply,
                    needs_reply_source: if nr.needs_reply { nr.source } else { None },
                    needs_reply_reason: nr.reason,
                    sub_matched_rule_id: None,
                    needs_reply_matched_rule_id: nr.matched_rule_id.clone(),
                    confidence,
                    provider_id,
                    matched_rule_id: nr.matched_rule_id,
                    reason: tab_reason.to_string(),
                    called_model: true,
                    leaves_device,
                    model_outcome: Some(outcome),
                    decision_signals: None,
                })
            }
        }
    }

    /// Runs the Updates sub-label pipeline strictly restricted to the 4 Updates sub-labels:
    /// `receipts`, `shipping`, `security`, `notifications`.
    ///
    /// Precedence: user correction (`sender_rules`) -> Security -> Shipping -> Receipts ->
    /// deterministic Notifications -> model (choosing ONLY among those 4 sub-labels) -> Notifications fallback.
    async fn classify_updates_sub_label(
        &self,
        input: &RuleInput,
        sender_rules: &[SenderRuleSpec],
        context: Option<Value>,
    ) -> ClassifyResult<UpdatesSubLabelOutcome> {
        if let Some(dec) = evaluate_updates_sub_label_rules(input, sender_rules) {
            return Ok(UpdatesSubLabelOutcome {
                sub_category: dec.category,
                source: dec.source,
                confidence: 1.0,
                provider_id: "rules".to_string(),
                matched_rule_id: dec.matched_rule_id,
                reason: dec.reason,
                called_model: false,
                leaves_device: false,
                model_outcome: None,
            });
        }

        let active_id = self.config.classifier.active.clone();
        let active_profile = self.get_profile(&active_id)?;

        if active_profile.kind == ClassifierProfileKind::Off {
            return Ok(UpdatesSubLabelOutcome::notifications_fallback(
                "off",
                "fallback:provider_off",
                false,
                false,
                None,
            ));
        }
        if self.config.privacy.local_only_mode && active_profile.badge.is_cloud {
            return Ok(UpdatesSubLabelOutcome::notifications_fallback(
                "local-only",
                "fallback:local_only_mode",
                false,
                false,
                None,
            ));
        }

        let req = DecisionRequest {
            request_id: Uuid::new_v4().to_string(),
            task: DecisionTaskKind::Choice,
            question: "Which Updates sub-label best matches this automated update thread? Choose ONLY one of: receipts, shipping, security, notifications.".to_string(),
            input_text: build_model_input(input),
            labels: UPDATES_SUB_LABELS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            context,
        };

        let outcome = match self.classify(req).await {
            Ok(outcome) => outcome,
            Err(ClassifyError::LocalOnlyModeBlocked { .. }) => {
                return Ok(UpdatesSubLabelOutcome::notifications_fallback(
                    "local-only",
                    "fallback:local_only_mode",
                    false,
                    false,
                    None,
                ));
            }
            Err(ClassifyError::CloudApiKeyRequired { .. }) => {
                return Ok(UpdatesSubLabelOutcome::notifications_fallback(
                    "no-api-key",
                    "fallback:cloud_api_key_missing",
                    false,
                    false,
                    None,
                ));
            }
            Err(err) => return Err(err),
        };

        let leaves_device = outcome.response.leaves_device;
        let provider_id = outcome.response.provider_id.clone();
        let confidence = outcome.response.confidence;

        let Some(proposed_label) = outcome.assigned_category.clone() else {
            return Ok(UpdatesSubLabelOutcome::notifications_fallback(
                &provider_id,
                "fallback:below_min_confidence",
                true,
                leaves_device,
                Some(outcome),
            ));
        };

        match normalize_updates_sub_label(&proposed_label) {
            Some(sub) => Ok(UpdatesSubLabelOutcome {
                sub_category: sub.to_string(),
                source: ClassificationSource::Model,
                confidence,
                provider_id,
                matched_rule_id: None,
                reason: "model:updates_sub_label".to_string(),
                called_model: true,
                leaves_device,
                model_outcome: Some(outcome),
            }),
            None => Ok(UpdatesSubLabelOutcome::notifications_fallback(
                &provider_id,
                "fallback:invalid_updates_sub_label",
                true,
                leaves_device,
                Some(outcome),
            )),
        }
    }

    /// Backwards-compatible wrapper around [`ClassifierRouter::classify_thread`] running in
    /// [`ClassificationMode::LocalFallback`]. Callers with per-account `AccountTabSource`
    /// should prefer [`ClassifierRouter::classify_thread`].
    pub async fn classify_with_rules(
        &self,
        input: &RuleInput,
        sender_rules: &[SenderRuleSpec],
        _options: RuleEvalOptions,
        _labels: Vec<String>,
        context: Option<Value>,
    ) -> ClassifyResult<ThreadClassificationResult> {
        self.classify_thread(
            input,
            sender_rules,
            ClassifyThreadOptions {
                mode: ClassificationMode::LocalFallback,
                latest_message_label_ids: None,
                resolved_gmail_category: None,
                ..Default::default()
            },
            context,
        )
        .await
    }

    /// Classifies a `DecisionRequest` using `classifier.active` and `classifier.fallback`,
    /// enforcing timeouts, `local_only_mode`, `ask_before_cloud_fallback`, and `min_confidence`.
    pub async fn classify(&self, req: DecisionRequest) -> ClassifyResult<ClassificationOutcome> {
        let active_id = self.config.classifier.active.clone();
        let active_profile = self.get_profile(&active_id)?;
        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));
        let local_only = self.config.privacy.local_only_mode;
        let ask_cloud = self.config.privacy.ask_before_cloud_fallback
            || self.config.classifier.ask_before_cloud_fallback;

        if local_only && active_profile.badge.is_cloud {
            return Err(ClassifyError::LocalOnlyModeBlocked {
                profile_id: active_id,
                host: active_profile.badge.host.clone(),
            });
        }

        let mut attempted = Vec::new();
        let mut last_error: Option<ClassifyError> = if self.profile_missing_cloud_key(active_profile)
        {
            Some(ClassifyError::CloudApiKeyRequired {
                profile_id: active_id.clone(),
                host: active_profile.badge.host.clone(),
            })
        } else {
            attempted.push(active_id.clone());
            match self
                .execute_provider(&active_id, &active_profile.provider, req.clone(), timeout, false)
                .await
            {
                Ok(resp) => {
                    return Ok(self.build_outcome(
                        resp,
                        active_profile.badge.clone(),
                        false,
                        attempted,
                    ));
                }
                Err(err) => Some(err),
            }
        };

        for fallback_id in &self.config.classifier.fallback {
            if fallback_id == &active_id {
                continue;
            }
            let fb_profile = self.get_profile(fallback_id)?;

            if local_only && fb_profile.badge.is_cloud {
                last_error = Some(ClassifyError::LocalOnlyModeBlocked {
                    profile_id: fallback_id.clone(),
                    host: fb_profile.badge.host.clone(),
                });
                continue;
            }

            if self.profile_missing_cloud_key(fb_profile) {
                last_error = Some(ClassifyError::CloudApiKeyRequired {
                    profile_id: fallback_id.clone(),
                    host: fb_profile.badge.host.clone(),
                });
                continue;
            }

            let mut user_approved = false;
            if !active_profile.badge.is_cloud && fb_profile.badge.is_cloud && ask_cloud {
                let prompt = CloudFallbackPrompt {
                    active_profile_id: active_id.clone(),
                    fallback_profile_id: fallback_id.clone(),
                    host: fb_profile.badge.host.clone(),
                    privacy_badge: fb_profile.badge.clone(),
                    request_id: req.request_id.clone(),
                };
                if !self.cloud_approver.approve_cloud_fallback(&prompt).await {
                    return Err(ClassifyError::CloudFallbackApprovalRequired {
                        profile_id: fallback_id.clone(),
                        host: fb_profile.badge.host.clone(),
                    });
                }
                user_approved = true;
            }

            attempted.push(fallback_id.clone());
            match self
                .execute_provider(
                    fallback_id,
                    &fb_profile.provider,
                    req.clone(),
                    timeout,
                    user_approved,
                )
                .await
            {
                Ok(resp) => {
                    return Ok(self.build_outcome(
                        resp,
                        fb_profile.badge.clone(),
                        true,
                        attempted,
                    ));
                }
                Err(err) => {
                    last_error = Some(err);
                }
            }
        }

        Err(last_error.unwrap_or_else(|| {
            ClassifyError::Core(HearthError::Config(
                "no classifier profiles available".to_string(),
            ))
        }))
    }

    /// Executes a single explicitly-selected profile (no silent fallback) on `req`,
    /// enforcing `local_only_mode`, cloud API key presence, and `timeout_ms`.
    /// Used by the Settings Classifier Test Area and side-by-side comparison.
    pub async fn classify_single_profile(
        &self,
        profile_id: &str,
        req: DecisionRequest,
    ) -> ClassifyResult<ClassificationOutcome> {
        let profile = self.get_profile(profile_id)?;
        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));

        if self.config.privacy.local_only_mode && profile.badge.is_cloud {
            return Err(ClassifyError::LocalOnlyModeBlocked {
                profile_id: profile_id.to_string(),
                host: profile.badge.host.clone(),
            });
        }

        if self.profile_missing_cloud_key(profile) {
            return Err(ClassifyError::CloudApiKeyRequired {
                profile_id: profile_id.to_string(),
                host: profile.badge.host.clone(),
            });
        }

        let resp = self
            .execute_provider(profile_id, &profile.provider, req, timeout, false)
            .await?;

        Ok(self.build_outcome(
            resp,
            profile.badge.clone(),
            false,
            vec![profile_id.to_string()],
        ))
    }

    /// Executes both `compare.primary` and `compare.secondary` on the same `DecisionRequest`,
    /// returning a `CompareReport` and recording structured comparison telemetry locally.
    pub async fn compare(&self, req: DecisionRequest) -> ClassifyResult<CompareReport> {
        let compare_cfg = self.config.classifier.compare.as_ref().ok_or_else(|| {
            ClassifyError::Core(HearthError::Config(
                "classifier.compare is not configured".to_string(),
            ))
        })?;
        if !compare_cfg.enabled {
            return Err(ClassifyError::Core(HearthError::Config(
                "classifier.compare.enabled is false".to_string(),
            )));
        }

        let primary_id = compare_cfg.primary.clone();
        let secondary_id = compare_cfg.secondary.clone();
        let primary_profile = self.get_profile(&primary_id)?;
        let secondary_profile = self.get_profile(&secondary_id)?;

        if self.config.privacy.local_only_mode {
            if primary_profile.badge.is_cloud {
                return Err(ClassifyError::LocalOnlyModeBlocked {
                    profile_id: primary_id,
                    host: primary_profile.badge.host.clone(),
                });
            }
            if secondary_profile.badge.is_cloud {
                return Err(ClassifyError::LocalOnlyModeBlocked {
                    profile_id: secondary_id,
                    host: secondary_profile.badge.host.clone(),
                });
            }
        }

        if self.profile_missing_cloud_key(primary_profile) {
            return Err(ClassifyError::CloudApiKeyRequired {
                profile_id: primary_id,
                host: primary_profile.badge.host.clone(),
            });
        }
        if self.profile_missing_cloud_key(secondary_profile) {
            return Err(ClassifyError::CloudApiKeyRequired {
                profile_id: secondary_id,
                host: secondary_profile.badge.host.clone(),
            });
        }

        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));
        let req_primary = req.clone();
        let req_secondary = req.clone();

        let ((primary_res, primary_ms), (secondary_res, secondary_ms)) = tokio::join!(
            async {
                let start = Instant::now();
                let res = self
                    .execute_provider(
                        &primary_id,
                        &primary_profile.provider,
                        req_primary,
                        timeout,
                        false,
                    )
                    .await;
                (res, start.elapsed().as_millis() as u64)
            },
            async {
                let start = Instant::now();
                let res = self
                    .execute_provider(
                        &secondary_id,
                        &secondary_profile.provider,
                        req_secondary,
                        timeout,
                        false,
                    )
                    .await;
                (res, start.elapsed().as_millis() as u64)
            }
        );

        let primary_response = primary_res?;
        let secondary_response = secondary_res?;

        let primary_outcome = self.build_outcome(
            primary_response.clone(),
            primary_profile.badge.clone(),
            false,
            vec![primary_id.clone()],
        );
        let secondary_outcome = self.build_outcome(
            secondary_response.clone(),
            secondary_profile.badge.clone(),
            false,
            vec![secondary_id.clone()],
        );

        let agreed = primary_response.label.is_some()
            && primary_response.label == secondary_response.label;
        let latency_delta_ms = secondary_ms as i64 - primary_ms as i64;

        let telemetry = CompareTelemetry {
            request_id: req.request_id.clone(),
            primary_profile_id: primary_id.clone(),
            secondary_profile_id: secondary_id.clone(),
            primary_label: primary_response.label.clone(),
            secondary_label: secondary_response.label.clone(),
            primary_confidence: primary_response.confidence,
            secondary_confidence: secondary_response.confidence,
            agreed,
            primary_latency_ms: primary_ms,
            secondary_latency_ms: secondary_ms,
            latency_delta_ms,
            recorded_at: Utc::now(),
        };
        tracing::info!(
            target: "hearth_classify::compare",
            request_id = %telemetry.request_id,
            primary_profile = %telemetry.primary_profile_id,
            secondary_profile = %telemetry.secondary_profile_id,
            primary_label = ?telemetry.primary_label,
            secondary_label = ?telemetry.secondary_label,
            primary_confidence = telemetry.primary_confidence,
            secondary_confidence = telemetry.secondary_confidence,
            agreed = telemetry.agreed,
            primary_latency_ms = telemetry.primary_latency_ms,
            secondary_latency_ms = telemetry.secondary_latency_ms,
            latency_delta_ms = telemetry.latency_delta_ms,
            "classifier comparison completed"
        );
        if let Some(sink) = &self.compare_sink {
            sink.record(telemetry);
        }

        Ok(CompareReport {
            request_id: req.request_id,
            primary_profile_id: primary_id,
            secondary_profile_id: secondary_id,
            primary_response,
            secondary_response,
            primary_outcome,
            secondary_outcome,
            agreed,
            primary_latency_ms: primary_ms,
            secondary_latency_ms: secondary_ms,
            latency_delta_ms,
        })
    }

    /// Checks `health()` and runs a synthetic sample `DecisionRequest` for the Settings UI.
    pub async fn test_connection(&self, profile_id: &str) -> ClassifyResult<ProviderHealth> {
        Ok(self.test_connection_detailed(profile_id).await?.health)
    }

    /// Checks `health()` and runs a synthetic sample `DecisionRequest`, returning both
    /// `ProviderHealth` (with measured `latency_ms` and sample label/confidence) and the
    /// optional sample `DecisionResponse`.
    pub async fn test_connection_detailed(
        &self,
        profile_id: &str,
    ) -> ClassifyResult<ConnectionTestReport> {
        let profile = self.get_profile(profile_id)?;
        if self.config.privacy.local_only_mode && profile.badge.is_cloud {
            return Err(ClassifyError::LocalOnlyModeBlocked {
                profile_id: profile_id.to_string(),
                host: profile.badge.host.clone(),
            });
        }
        if self.profile_missing_cloud_key(profile) {
            return Ok(ConnectionTestReport {
                health: ProviderHealth {
                    provider_id: profile_id.to_string(),
                    status: HealthStatus::Unavailable,
                    latency_ms: Some(0),
                    message: Some(format!(
                        "Cloud profile '{profile_id}' ({}) requires an API key before connecting",
                        profile.badge.host
                    )),
                    checked_at: Utc::now(),
                },
                sample_response: None,
            });
        }

        match profile.kind {
            ClassifierProfileKind::Off => {
                let health = profile.provider.health().await?;
                return Ok(ConnectionTestReport {
                    health,
                    sample_response: None,
                });
            }
            ClassifierProfileKind::Logprob => {
                let health = profile.provider.health().await?;
                return Ok(ConnectionTestReport {
                    health,
                    sample_response: None,
                });
            }
            ClassifierProfileKind::Jev
            | ClassifierProfileKind::JevCompatible
            | ClassifierProfileKind::GeminiDecision
            | ClassifierProfileKind::OpenaiDecision => {}
        }

        let timeout = Duration::from_millis(self.config.classifier.timeout_ms.max(1));
        let health_check = with_call_context(
            ClassifyCallContext {
                user_approved: false,
                timeout: Some(timeout),
            },
            tokio::time::timeout(timeout, profile.provider.health()),
        )
        .await;

        let health_status_hint = match health_check {
            Ok(Ok(h)) => h,
            Ok(Err(err)) => ProviderHealth {
                provider_id: profile_id.to_string(),
                status: HealthStatus::Unavailable,
                latency_ms: None,
                message: Some(err.to_string()),
                checked_at: Utc::now(),
            },
            Err(_) => ProviderHealth {
                provider_id: profile_id.to_string(),
                status: HealthStatus::Unavailable,
                latency_ms: Some(timeout.as_millis() as u64),
                message: Some(format!("health check timed out after {}ms", timeout.as_millis())),
                checked_at: Utc::now(),
            },
        };

        // If health failed for reasons other than a missing `/health` route (HTTP 404),
        // fail fast instead of burning a second timeout on the sample request.
        let health_is_missing_route = health_status_hint
            .message
            .as_deref()
            .is_some_and(|m| m.contains("HTTP 404"));
        if health_status_hint.status == HealthStatus::Unavailable && !health_is_missing_route {
            return Ok(ConnectionTestReport {
                health: health_status_hint,
                sample_response: None,
            });
        }

        let sample_req = synthetic_connection_test_request();
        let sample_start = Instant::now();
        let sample_res = self
            .execute_provider(profile_id, &profile.provider, sample_req, timeout, false)
            .await;
        let sample_latency_ms = sample_start.elapsed().as_millis() as u64;

        match sample_res {
            Ok(resp) => {
                let status = match health_status_hint.status {
                    HealthStatus::Degraded => HealthStatus::Degraded,
                    _ => HealthStatus::Healthy,
                };
                let label_display = resp.label.as_deref().unwrap_or("none");
                let msg = format!(
                    "Sample: {label_display} ({:.0}%)",
                    resp.confidence * 100.0
                );
                Ok(ConnectionTestReport {
                    health: ProviderHealth {
                        provider_id: profile_id.to_string(),
                        status,
                        latency_ms: Some(sample_latency_ms),
                        message: Some(msg),
                        checked_at: Utc::now(),
                    },
                    sample_response: Some(resp),
                })
            }
            Err(err) => {
                let latency_ms = health_status_hint.latency_ms;
                Ok(ConnectionTestReport {
                    health: ProviderHealth {
                        provider_id: profile_id.to_string(),
                        status: HealthStatus::Unavailable,
                        latency_ms,
                        message: Some(err.to_string()),
                        checked_at: Utc::now(),
                    },
                    sample_response: None,
                })
            }
        }
    }

    fn profile_missing_cloud_key(&self, profile: &RegisteredProfile) -> bool {
        if !profile.badge.is_cloud {
            return false;
        }
        let Some(item) = profile.keychain_item.as_deref() else {
            return true;
        };
        match self.secret_store.get_secret(item) {
            Ok(Some(secret)) => secret.trim().is_empty(),
            _ => true,
        }
    }

    pub(crate) fn get_profile(&self, profile_id: &str) -> ClassifyResult<&RegisteredProfile> {
        self.profiles.get(profile_id).ok_or_else(|| {
            ClassifyError::Core(HearthError::NotFound(format!(
                "classifier profile '{profile_id}' not found"
            )))
        })
    }

    async fn execute_provider(
        &self,
        profile_id: &str,
        provider: &Arc<dyn DecisionProvider>,
        req: DecisionRequest,
        timeout: Duration,
        user_approved: bool,
    ) -> ClassifyResult<DecisionResponse> {
        let ctx = ClassifyCallContext {
            user_approved,
            timeout: Some(timeout),
        };
        let res = with_call_context(ctx, async {
            tokio::time::timeout(timeout, provider.decide(req)).await
        })
        .await;

        match res {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(err)) => Err(ClassifyError::Core(err)),
            Err(_) => Err(ClassifyError::Timeout {
                profile_id: profile_id.to_string(),
                timeout_ms: timeout.as_millis() as u64,
            }),
        }
    }

    fn build_outcome(
        &self,
        response: DecisionResponse,
        privacy_badge: PrivacyBadge,
        used_fallback: bool,
        attempted_profiles: Vec<String>,
    ) -> ClassificationOutcome {
        let assigned_category = if response.confidence >= self.config.classifier.min_confidence {
            response.label.clone()
        } else {
            None
        };
        ClassificationOutcome {
            response,
            assigned_category,
            privacy_badge,
            used_fallback,
            attempted_profiles,
        }
    }
}

struct UpdatesSubLabelOutcome {
    sub_category: String,
    source: ClassificationSource,
    confidence: f64,
    provider_id: String,
    matched_rule_id: Option<String>,
    reason: String,
    called_model: bool,
    leaves_device: bool,
    model_outcome: Option<ClassificationOutcome>,
}

impl UpdatesSubLabelOutcome {
    fn notifications_fallback(
        provider_id: &str,
        reason: &str,
        called_model: bool,
        leaves_device: bool,
        model_outcome: Option<ClassificationOutcome>,
    ) -> Self {
        Self {
            sub_category: CAT_NOTIFICATIONS.to_string(),
            source: ClassificationSource::Fallback,
            confidence: model_outcome
                .as_ref()
                .map(|o| o.response.confidence)
                .unwrap_or(0.0),
            provider_id: provider_id.to_string(),
            matched_rule_id: None,
            reason: reason.to_string(),
            called_model,
            leaves_device,
            model_outcome,
        }
    }
}

fn primary_fallback(
    provider_id: &str,
    reason: &str,
    called_model: bool,
    leaves_device: bool,
    model_outcome: Option<ClassificationOutcome>,
    nr: crate::rules::NeedsReplyDecision,
) -> ThreadClassificationResult {
    ThreadClassificationResult {
        category: CAT_PRIMARY.to_string(),
        category_id: category_id_for_slug(CAT_PRIMARY),
        source: ClassificationSource::Fallback,
        sub_category: None,
        sub_category_id: None,
        sub_source: None,
        needs_reply: nr.needs_reply,
        needs_reply_source: if nr.needs_reply { nr.source } else { None },
        needs_reply_reason: nr.reason,
        sub_matched_rule_id: None,
        needs_reply_matched_rule_id: nr.matched_rule_id.clone(),
        confidence: model_outcome
            .as_ref()
            .map(|o| o.response.confidence)
            .unwrap_or(0.0),
        provider_id: provider_id.to_string(),
        matched_rule_id: nr.matched_rule_id,
        reason: reason.to_string(),
        called_model,
        leaves_device,
        model_outcome,
        decision_signals: None,
    }
}

fn synthetic_connection_test_request() -> DecisionRequest {
    DecisionRequest {
        request_id: format!("healthcheck-{}", Uuid::new_v4()),
        task: DecisionTaskKind::Choice,
        question: "Which Updates sub-label fits this synthetic connection check?".to_string(),
        input_text: "Subject: Synthetic Invoice #1001\nSender-Domain: example.invalid\nBulk: true\nUser-Replied: false\n\nSynthetic invoice receipt.".to_string(),
        labels: UPDATES_SUB_LABELS.iter().map(|s| (*s).to_string()).collect(),
        context: None,
    }
}

impl std::fmt::Debug for ClassifierRouter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClassifierRouter")
            .field("active", &self.config.classifier.active)
            .field("fallback", &self.config.classifier.fallback)
            .field("profiles", &self.profiles.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Helper to convert a `CoreResult<T>` into `ClassifyResult<T>`.
#[allow(dead_code)]
fn _assert_core_compat<T>(r: CoreResult<T>) -> ClassifyResult<T> {
    r.map_err(ClassifyError::from)
}
