//! Phase 1D stub crate for swappable `DecisionProvider` implementations (`jev`, `jev_compatible`, `logprob`, `off`).

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HealthStatus, HearthError, LabelScore,
    ProviderHealth, Result,
};

/// Rule-only offline classifier stub (`kind = "off"`).
#[derive(Debug, Default, Clone)]
pub struct OffDecisionProvider;

impl OffDecisionProvider {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl DecisionProvider for OffDecisionProvider {
    fn id(&self) -> &str {
        "off"
    }

    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse> {
        let first_label = req.labels.first().cloned();
        let scores = match &first_label {
            Some(label) => vec![LabelScore {
                label: label.clone(),
                probability: 0.0,
            }],
            None => Vec::new(),
        };
        Ok(DecisionResponse {
            request_id: req.request_id,
            provider_id: self.id().to_string(),
            model: "rules-only".to_string(),
            label: first_label,
            confidence: 0.0,
            scores,
            raw_score: None,
            latency_ms: 0,
            leaves_device: false,
        })
    }

    async fn health(&self) -> Result<ProviderHealth> {
        Ok(ProviderHealth {
            provider_id: self.id().to_string(),
            status: HealthStatus::Healthy,
            latency_ms: Some(0),
            message: Some("Rules-only mode (no AI requests)".to_string()),
            checked_at: Utc::now(),
        })
    }

    fn leaves_device(&self) -> bool {
        false
    }
}

/// Placeholder router for Phase 1D (`jev` / `jev_compatible` / fallback / compare).
#[derive(Debug, Default, Clone)]
pub struct ClassifierRouter;

impl ClassifierRouter {
    pub fn not_yet_implemented() -> Result<DecisionResponse> {
        Err(HearthError::NotImplemented(
            "ClassifierRouter will be implemented in Phase 1D".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::DecisionTaskKind;

    #[tokio::test]
    async fn off_provider_stays_on_device() {
        let provider = OffDecisionProvider::new();
        assert!(!provider.leaves_device());
        let health = provider.health().await.unwrap();
        assert_eq!(health.status, HealthStatus::Healthy);

        let resp = provider
            .decide(DecisionRequest {
                request_id: "r1".to_string(),
                task: DecisionTaskKind::Choice,
                question: "Category?".to_string(),
                input_text: "Receipt".to_string(),
                labels: vec!["important".to_string(), "receipts".to_string()],
                context: None,
            })
            .await
            .unwrap();
        assert!(!resp.leaves_device);
        assert_eq!(resp.provider_id, "off");
    }
}
