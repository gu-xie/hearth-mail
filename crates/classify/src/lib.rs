//! Phase 1D classifier providers (`jev`, `jev_compatible`, `logprob`, `off`) and
//! `ClassifierRouter` orchestration (fallbacks, timeouts, privacy guards, compare mode,
//! connection testing, and `network_log` auditing).

pub mod error;
mod http;
pub mod network_log;
pub mod providers;
pub mod router;

pub use error::{ClassifyError, ClassifyResult};
pub use network_log::{
    privacy_badge_for_url, DatabaseNetworkLogSink, InMemoryNetworkLogSink, NetworkLogSink,
    NoopNetworkLogSink,
};
pub use providers::{
    build_provider, JevCompatibleProvider, JevProvider, LogprobProvider, OffDecisionProvider,
    OffProvider, DEFAULT_JEV_COMPATIBLE_HEALTH_PATH, DEFAULT_JEV_COMPATIBLE_MODEL,
    DEFAULT_JEV_COMPATIBLE_PATH, DEFAULT_JEV_DECIDE_PATH, DEFAULT_JEV_HEALTH_PATH,
    DEFAULT_JEV_KEYCHAIN_ITEM, DEFAULT_JEV_MODEL, DEFAULT_JEV_SYSTEMONE_PATH,
};
pub use router::{
    AllowCloudFallbackApprover, ClassificationOutcome, ClassifierRouter, CloudFallbackApprover,
    CloudFallbackPrompt, CompareReport, CompareTelemetry, CompareTelemetrySink,
    ConnectionTestReport, DenyCloudFallbackApprover, FnCloudFallbackApprover,
    InMemoryCompareTelemetrySink,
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
