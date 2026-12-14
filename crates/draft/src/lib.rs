//! Phase 1F stub crate for OpenAI-compatible AI drafting (`DraftProvider`).
//!
//! HARD RULE #1: Drafting only generates reply text and never sends email.

use async_trait::async_trait;
use chrono::Utc;
use hearth_core::{
    DraftProvider, DraftRequest, DraftResponse, HealthStatus, HearthError, ProviderHealth, Result,
};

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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn off_draft_provider_never_leaves_device() {
        let provider = OffDraftProvider::new();
        assert!(!provider.leaves_device());
        let health = provider.health().await.unwrap();
        assert_eq!(health.status, HealthStatus::Disabled);
    }
}
