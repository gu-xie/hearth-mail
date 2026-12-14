use async_trait::async_trait;
use hearth_core::{
    DecisionProvider, DecisionRequest, DecisionResponse, HearthError, ProviderHealth, Result,
};

use crate::network_log::privacy_badge_for_url;

const UNSUPPORTED_MESSAGE: &str = "logprob provider is planned for a future release";

/// Future logprob-based classifier provider stub (`kind = "logprob"`).
#[derive(Debug, Clone)]
pub struct LogprobProvider {
    id: String,
    leaves_device: bool,
}

impl Default for LogprobProvider {
    fn default() -> Self {
        Self::new("logprob", None)
    }
}

impl LogprobProvider {
    pub fn new(id: impl Into<String>, base_url: Option<&str>) -> Self {
        let leaves_device = base_url
            .and_then(|u| privacy_badge_for_url(u).ok())
            .map(|b| b.leaves_device)
            .unwrap_or(false);
        Self {
            id: id.into(),
            leaves_device,
        }
    }
}

#[async_trait]
impl DecisionProvider for LogprobProvider {
    fn id(&self) -> &str {
        &self.id
    }

    async fn decide(&self, _req: DecisionRequest) -> Result<DecisionResponse> {
        Err(HearthError::Unsupported(UNSUPPORTED_MESSAGE.to_string()))
    }

    async fn health(&self) -> Result<ProviderHealth> {
        Err(HearthError::Unsupported(UNSUPPORTED_MESSAGE.to_string()))
    }

    fn leaves_device(&self) -> bool {
        self.leaves_device
    }
}
