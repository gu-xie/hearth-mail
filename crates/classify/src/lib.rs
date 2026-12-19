//! Phase 1D classifier providers (`jev`, `jev_compatible`, `logprob`, `off`) and
//! `ClassifierRouter` orchestration (fallbacks, timeouts, privacy guards, compare mode,
//! connection testing, and `network_log` auditing).

pub mod batch_engine;
pub mod error;
pub mod eval;
mod http;
pub mod network_log;
pub mod providers;
pub mod router;
pub mod rule_config;
pub mod rules;

pub use batch_engine::{
    ActiveClassifierCapabilities, BatchClassifyItem, CorrectionExample, RankedSearchCandidate,
    SearchCandidateInput, SearchRerankReport, SmartRuleSpec, MAX_IN_CONTEXT_CORRECTIONS,
    MAX_QUESTIONS_PER_BATCH, MAX_SEARCH_RERANK_CANDIDATES, URGENCY_SCORE_CRITERIA,
};
pub use error::{ClassifyError, ClassifyResult};
pub use network_log::{
    privacy_badge_for_url, DatabaseNetworkLogSink, InMemoryNetworkLogSink, NetworkLogSink,
    NoopNetworkLogSink,
};
pub use providers::{
    build_provider, label_criterion_description, JevCompatibleProvider, JevProvider,
    LogprobProvider, OffDecisionProvider, OffProvider, DEFAULT_JEV_COMPATIBLE_HEALTH_PATH,
    DEFAULT_JEV_COMPATIBLE_MODEL, DEFAULT_JEV_COMPATIBLE_PATH, DEFAULT_JEV_DECIDE_PATH,
    DEFAULT_JEV_HEALTH_PATH, DEFAULT_JEV_KEYCHAIN_ITEM, DEFAULT_JEV_MODEL,
    DEFAULT_JEV_SYSTEMONE_PATH,
};
pub use router::{
    AllowCloudFallbackApprover, ClassificationOutcome, ClassifierRouter, ClassifyThreadOptions,
    CloudFallbackApprover, CloudFallbackPrompt, CompareReport, CompareTelemetry,
    CompareTelemetrySink, ConnectionTestReport, DenyCloudFallbackApprover, FnCloudFallbackApprover,
    InMemoryCompareTelemetrySink, ThreadClassificationResult,
};
pub use rule_config::{
    category_id_for_slug, gmail_category_label_to_tab, is_top_level_tab,
    is_updates_sub_label, normalize_category_slug, normalize_top_level_tab,
    normalize_updates_sub_label, ALL_CATEGORIES, CAT_FORUMS, CAT_NEEDS_REPLY, CAT_NEWSLETTERS,
    CAT_NOTIFICATIONS, CAT_PRIMARY, CAT_PROMOTIONS, CAT_RECEIPTS, CAT_SECURITY, CAT_SHIPPING,
    CAT_SOCIAL, CAT_SPAM, CAT_UPDATES, FALLBACK_MODEL_LABELS, GMAIL_CATEGORY_FORUMS,
    GMAIL_CATEGORY_LABELS, GMAIL_CATEGORY_PERSONAL, GMAIL_CATEGORY_PROMOTIONS,
    GMAIL_CATEGORY_SOCIAL, GMAIL_CATEGORY_UPDATES, TOP_LEVEL_TABS, UPDATES_SUB_LABELS,
};
pub use rules::{
    apply_bulk_guard, build_model_input, contains_phrase, domain_matches,
    evaluate_fallback_tab_rules, evaluate_needs_reply, evaluate_rules, evaluate_rules_with_options,
    evaluate_updates_sub_label_rules, extract_email_address, extract_sender_domain,
    infer_bulk_fallback_category, is_bulk_or_noreply, is_noreply_address,
    matches_sender_rule, matches_subject_pattern, resolve_gmail_category_for_input,
    resolve_gmail_category_from_label_ids, resolve_gmail_category_from_messages,
    ClassificationMode, ClassificationSource, FallbackTabDecision, NeedsReplyDecision,
    RuleDecision, RuleEvalOptions, RuleInput, SenderRuleSpec, MAX_MODEL_BODY_CHARS,
};

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::{DecisionProvider, DecisionRequest, DecisionTaskKind, HealthStatus, HearthError};

    #[tokio::test]
    async fn off_provider_makes_no_network_calls_and_is_disabled() {
        let provider = OffProvider::new();
        assert!(!provider.leaves_device());
        let health = provider.health().await.unwrap();
        assert_eq!(health.status, HealthStatus::Disabled);

        let resp = provider
            .decide(DecisionRequest {
                request_id: "r1".to_string(),
                task: DecisionTaskKind::Choice,
                question: "Category?".to_string(),
                input_text: "Synthetic receipt".to_string(),
                labels: vec!["important".to_string(), "receipts".to_string()],
                context: None,
            })
            .await
            .unwrap();
        assert!(!resp.leaves_device);
        assert_eq!(resp.provider_id, "off");
        assert_eq!(resp.label, None);
        assert_eq!(resp.confidence, 0.0);
    }

    #[tokio::test]
    async fn logprob_provider_returns_unsupported() {
        let provider = LogprobProvider::default();
        let err = provider
            .decide(DecisionRequest {
                request_id: "r2".to_string(),
                task: DecisionTaskKind::Choice,
                question: "Category?".to_string(),
                input_text: "Synthetic test".to_string(),
                labels: vec!["important".to_string()],
                context: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, HearthError::Unsupported(_)));
        assert!(err.to_string().contains("future release"));

        let health_err = provider.health().await.unwrap_err();
        assert!(matches!(health_err, HearthError::Unsupported(_)));
    }
}
