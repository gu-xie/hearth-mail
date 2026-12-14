//! Phase 1A stub crate for Gmail API sync (`history.list`), OAuth loopback + PKCE, and mutations.

use async_trait::async_trait;
use hearth_core::{
    Account, FetchedThread, HearthError, MailProvider, MailProviderKind, Operation, Result,
    SendResult, SyncResult, UserInitiatedSend,
};

#[derive(Debug, Default, Clone)]
pub struct GmailProvider;

impl GmailProvider {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl MailProvider for GmailProvider {
    fn id(&self) -> &str {
        "gmail"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Gmail
    }

    async fn sync(&self, _account: &Account) -> Result<SyncResult> {
        Err(HearthError::NotImplemented(
            "Gmail sync will be implemented in Phase 1A".to_string(),
        ))
    }

    async fn fetch_thread(
        &self,
        _account: &Account,
        _provider_thread_id: &str,
    ) -> Result<FetchedThread> {
        Err(HearthError::NotImplemented(
            "Gmail fetch_thread will be implemented in Phase 1A".to_string(),
        ))
    }

    async fn apply_op(&self, _account: &Account, _op: &Operation) -> Result<()> {
        Err(HearthError::NotImplemented(
            "Gmail apply_op will be implemented in Phase 1A".to_string(),
        ))
    }

    async fn send_message(
        &self,
        _account: &Account,
        req: &UserInitiatedSend,
    ) -> Result<SendResult> {
        if !req.is_user_confirmed() {
            return Err(HearthError::ExplicitSendConfirmationRequired);
        }
        Err(HearthError::NotImplemented(
            "Gmail send_message will be implemented in Phase 1A".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gmail_provider_identifies_as_gmail() {
        let provider = GmailProvider::new();
        assert_eq!(provider.id(), "gmail");
        assert_eq!(provider.kind(), MailProviderKind::Gmail);
    }
}
