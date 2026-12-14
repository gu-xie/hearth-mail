use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HealthStatus, ProviderHealth, Result,
};

/// Rules-only / no-AI classifier provider (`kind = "off"`).
///
/// Makes zero network calls (`leaves_device() == false`) and reports
/// `HealthStatus::Disabled`.
#[derive(Debug, Clone)]
pub struct OffProvider {
    id: String,
}

impl Default for OffProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl OffProvider {
    pub fn new() -> Self {
        Self {
            id: "off".to_string(),
        }
    }

    pub fn with_id(id: impl Into<String>) -> Self {
        Self { id: id.into() }
    }
}

/// Backwards-compatible alias for `OffProvider`.
pub type OffDecisionProvider = OffProvider;

#[async_trait]
impl DecisionProvider for OffProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse> {
        Ok(DecisionResponse {
            request_id: req.request_id,
            provider_id: self.id.clone(),
            model: "rules-only".to_string(),
            label: None,
            confidence: 0.0,
            scores: Vec::new(),
            raw_score: None,
            latency_ms: 0,
            leaves_device: false,
        })
    }

    async fn health(&self) -> Result<ProviderHealth> {
        Ok(ProviderHealth {
            provider_id: self.id.clone(),
            status: HealthStatus::Disabled,
            latency_ms: Some(0),
            message: Some("AI classification disabled (rules-only mode)".to_string()),
            checked_at: Utc::now(),
        })
    }

    fn leaves_device(&self) -> bool {
        false
    }
}
