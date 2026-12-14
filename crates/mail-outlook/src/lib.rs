//! Phase 2 stub crate for Microsoft Graph (Outlook) delta sync & mail operations.

use async_trait::async_trait;
use hearth_core::{
    Account, FetchedThread, HearthError, MailProvider, MailProviderKind, Operation, Result,
    SendResult, SyncResult, UserInitiatedSend,
};

#[derive(Debug, Default, Clone)]
pub struct OutlookProvider;

impl OutlookProvider {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl MailProvider for OutlookProvider {
    fn id(&self) -> &str {
        "outlook"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Outlook
    }

    async fn sync(&self, _account: &Account) -> Result<SyncResult> {
        Err(HearthError::Unsupported(
            "OutlookProvider sync is scheduled for Phase 2".to_string(),
        ))
    }

    async fn fetch_thread(
        &self,
        _account: &Account,
        _provider_thread_id: &str,
    ) -> Result<FetchedThread> {
        Err(HearthError::Unsupported(
            "OutlookProvider fetch_thread is scheduled for Phase 2".to_string(),
        ))
    }

    async fn apply_op(&self, _account: &Account, _op: &Operation) -> Result<()> {
        Err(HearthError::Unsupported(
            "OutlookProvider apply_op is scheduled for Phase 2".to_string(),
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
        Err(HearthError::Unsupported(
            "OutlookProvider send_message is scheduled for Phase 2".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use hearth_core::{EmailAddress, OpKind, OpStatus};

    fn sample_account() -> Account {
        let now = Utc::now();
        Account {
            id: "acc-outlook-test".to_string(),
            provider: MailProviderKind::Outlook,
            email: "test@example.com".to_string(),
            display_name: Some("Test User".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn outlook_provider_stub_returns_unsupported() {
        let provider = OutlookProvider::new();
        assert_eq!(provider.id(), "outlook");
        assert_eq!(provider.kind(), MailProviderKind::Outlook);

        let account = sample_account();
        assert!(matches!(
            provider.sync(&account).await,
            Err(HearthError::Unsupported(_))
        ));
        assert!(matches!(
            provider.fetch_thread(&account, "thr-1").await,
            Err(HearthError::Unsupported(_))
        ));

        let now = Utc::now();
        let op = Operation {
            id: "op-1".to_string(),
            account_id: account.id.clone(),
            thread_id: "thr-1".to_string(),
            message_id: None,
            kind: OpKind::Archive,
            payload_json: None,
            status: OpStatus::Pending,
            attempts: 0,
            max_attempts: 5,
            last_error: None,
            undo_of_op_id: None,
            available_at: now,
            created_at: now,
            updated_at: now,
        };
        assert!(matches!(
            provider.apply_op(&account, &op).await,
            Err(HearthError::Unsupported(_))
        ));

        let send = UserInitiatedSend::from_explicit_user_action(
            account.id.clone(),
            vec![EmailAddress {
                name: None,
                email: "recipient@example.com".to_string(),
            }],
            vec![],
            vec![],
            "Hi".to_string(),
            "Hello".to_string(),
            None,
            None,
            None,
            true,
        )
        .unwrap();
        assert!(matches!(
            provider.send_message(&account, &send).await,
            Err(HearthError::Unsupported(_))
        ));
    }
}
