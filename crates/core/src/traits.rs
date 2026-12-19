use async_trait::async_trait;

use crate::error::{HearthError, Result};
use crate::types::{
    Account, DecisionRequest, DecisionResponse, DraftRequest, DraftResponse, FetchedThread,
    MailProviderKind, MultiDecisionRequest, MultiDecisionResponse, Operation, ProviderHealth,
    SendResult, SyncResult, UserInitiatedSend,
};

/// Mail backend abstraction (Gmail API in Phase 1A, Microsoft Graph in Phase 2).
///
/// HARD RULE #1: `apply_op` handles queued non-sending mutations only.
/// `send_message` requires a `UserInitiatedSend` constructed from an explicit user Send action.
#[async_trait]
pub trait MailProvider: Send + Sync {
    fn id(&self) -> &str;
    fn kind(&self) -> MailProviderKind;

    async fn sync(&self, account: &Account) -> Result<SyncResult>;
    async fn fetch_thread(&self, account: &Account, provider_thread_id: &str)
        -> Result<FetchedThread>;
    async fn apply_op(&self, account: &Account, op: &Operation) -> Result<()>;
    async fn send_message(
        &self,
        account: &Account,
        req: &UserInitiatedSend,
    ) -> Result<SendResult>;
}

/// Swappable classifier provider abstraction (Jev, Gemini Decision, OpenAI Decision, Clef / jev_compatible, logprob, off).
#[async_trait]
pub trait DecisionProvider: Send + Sync {
    fn id(&self) -> &str;
    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse>;
    async fn health(&self) -> Result<ProviderHealth>;
    fn leaves_device(&self) -> bool;

    /// Whether this provider natively evaluates multiple structured questions (`choice`, `noul`,
    /// `score`) in a single prefill pass via [`Self::decide_multi`].
    fn supports_multi_question(&self) -> bool {
        false
    }

    /// Whether this provider natively supports ordered `score` rubrics inside [`Self::decide_multi`].
    fn supports_score_questions(&self) -> bool {
        false
    }

    /// Whether this provider natively accepts inline multimodal attachments (images/PDFs).
    fn supports_multimodal(&self) -> bool {
        false
    }

    /// Maximum number of emails safe to pack into one shared-rubric inverted batch call.
    /// Providers that do not support inverted batching return `1`.
    fn max_batch_emails(&self) -> usize {
        1
    }

    /// Evaluates multiple independent structured questions against one shared input in a single pass.
    async fn decide_multi(&self, _req: MultiDecisionRequest) -> Result<MultiDecisionResponse> {
        Err(HearthError::Unsupported(format!(
            "classifier provider '{}' does not support multi-question decisions",
            self.id()
        )))
    }
}

/// Swappable AI drafting provider abstraction (OpenAI-compatible / off).
///
/// HARD RULE #1: Drafting produces suggested text only and has no send capability.
#[async_trait]
pub trait DraftProvider: Send + Sync {
    fn id(&self) -> &str;
    async fn draft(&self, req: DraftRequest) -> Result<DraftResponse>;
    async fn health(&self) -> Result<ProviderHealth>;
    fn leaves_device(&self) -> bool;
}

/// Secret storage abstraction (macOS Keychain at runtime, `InMemorySecretStore` in tests).
///
/// HARD RULE #2: OAuth tokens and API keys must only reside here, never in `config.toml` or SQLite.
pub trait SecretStore: Send + Sync {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>>;
    fn set_secret(&self, item_key: &str, value: &str) -> Result<()>;
    fn delete_secret(&self, item_key: &str) -> Result<()>;

    fn has_secret(&self, item_key: &str) -> Result<bool> {
        Ok(self.get_secret(item_key)?.is_some())
    }
}
