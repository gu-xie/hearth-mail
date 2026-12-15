//! Phase 1D classifier providers (`jev`, `jev_compatible`, `logprob`, `off`) and
//! `ClassifierRouter` orchestration (fallbacks, timeouts, privacy guards, compare mode,
//! connection testing, and `network_log` auditing).

pub mod error;
pub mod eval;
mod http;
pub mod network_log;
pub mod providers;
pub mod router;
pub mod rule_config;
pub mod rules;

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
    AllowCloudFallbackApprover, ClassificationOutcome, ClassifierRouter, CloudFallbackApprover,
    CloudFallbackPrompt, CompareReport, CompareTelemetry, CompareTelemetrySink,
    ConnectionTestReport, DenyCloudFallbackApprover, FnCloudFallbackApprover,
    InMemoryCompareTelemetrySink, ThreadClassificationResult,
};
pub use rule_config::{
    category_id_for_slug, default_relay_allowlist, normalize_category_slug, ALL_CATEGORIES,
    CAT_NEEDS_REPLY, CAT_NEWSLETTERS, CAT_NOTIFICATIONS, CAT_PROMOTIONS, CAT_RECEIPTS,
    CAT_SECURITY, CAT_SHIPPING, CAT_SOCIAL, CAT_SPAM,
};
pub use rules::{
    apply_bulk_guard, build_model_input, contains_phrase, domain_matches, evaluate_rules,
    evaluate_rules_with_options, extract_email_address, extract_sender_domain,
    infer_bulk_fallback_category, is_bulk_or_noreply, is_noreply_address, match_relay_allowlist,
    matches_sender_rule, matches_subject_pattern, ClassificationSource, RuleDecision,
    RuleEvalOptions, RuleInput, SenderRuleSpec, MAX_MODEL_BODY_CHARS,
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
