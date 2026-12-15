pub mod ai_http;
pub mod config;
pub mod db;
pub mod error;
pub mod outbox;
pub mod privacy;
pub mod secrets;
pub mod traits;
pub mod types;

pub use config::{
    classifier_profile_privacy_badge, default_config_path, draft_profile_privacy_badge,
    load_config, load_or_default_config, parse_config, save_config, serialize_config,
    validate_config, AppConfig, ClassifierCompareConfig, ClassifierConfig, ClassifierProfile,
    ClassifierProfileKind, ColorPalette, DraftProfile, DraftProfileKind, DraftingConfig,
    LayoutConfig, LayoutDensity, NotificationsConfig, OnboardingConfig, PrivacyConfig,
    QuietHoursConfig, ThemeMode, UpdatesConfig, APP_SUPPORT_DIR_NAME,
};
pub use db::Database;
pub use error::{HearthError, Result};
pub use outbox::{
    begin_send_intent, compute_body_hash, count_in_flight_send_intents, get_send_intent,
    list_unresolved_send_intents, mark_send_intent_failed, mark_send_intent_sent,
    mark_send_intent_unknown, recover_stale_pending_send_intents, BeginSendIntentOutcome,
    NewSendIntent, SendIntent, SendIntentStatus,
};
pub use privacy::{classify_endpoint_privacy, offline_privacy_badge};
pub use secrets::{InMemorySecretStore, KeychainSecretStore};
pub use traits::{DecisionProvider, DraftProvider, MailProvider, SecretStore};
pub use types::{
    Account, Category, DecisionRequest, DecisionResponse, DecisionTaskKind, DraftRequest,
    DraftResponse, DraftTone, EmailAddress, FetchedThread, HealthStatus, Label, LabelKind,
    LabelScore, MailProviderKind, Message, NetworkLogEntry, NetworkLogPurpose, OpKind, OpStatus,
    Operation, PrivacyBadge, PrivacyScope, ProviderHealth, SendResult, SyncResult, Thread,
    UserInitiatedSend,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_initiated_send_requires_explicit_confirmation() {
        let unconfirmed = UserInitiatedSend::from_explicit_user_action(
            "acc-1".to_string(),
            vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            vec![],
            vec![],
            "Subject".to_string(),
            "Hello".to_string(),
            None,
            None,
            None,
            false,
        );
        assert!(matches!(
            unconfirmed,
            Err(HearthError::ExplicitSendConfirmationRequired)
        ));

        let confirmed = UserInitiatedSend::from_explicit_user_action(
            "acc-1".to_string(),
            vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            vec![],
            vec![],
            "Subject".to_string(),
            "Hello".to_string(),
            None,
            None,
            None,
            true,
        )
        .expect("explicit confirmation should succeed");
        assert!(confirmed.is_user_confirmed());
    }

    #[test]
    fn decision_request_and_response_follow_jev_json_format() {
        let req = DecisionRequest {
            request_id: "req-1".to_string(),
            task: DecisionTaskKind::Choice,
            question: "Which inbox category fits this email?".to_string(),
            input_text: "From: billing@example.com\nSubject: Your invoice #1042".to_string(),
            labels: vec![
                "important".to_string(),
                "needs-reply".to_string(),
                "newsletters".to_string(),
                "receipts".to_string(),
                "notifications".to_string(),
            ],
            context: None,
        };
        let json = serde_json::to_value(&req).unwrap();
        assert_eq!(json["task"], "choice");
        assert_eq!(json["labels"][3], "receipts");

        let resp = DecisionResponse {
            request_id: "req-1".to_string(),
            provider_id: "strix".to_string(),
            model: "clef-flash".to_string(),
            label: Some("receipts".to_string()),
            confidence: 0.94,
            scores: vec![
                LabelScore {
                    label: "receipts".to_string(),
                    probability: 0.94,
                },
                LabelScore {
                    label: "notifications".to_string(),
                    probability: 0.06,
                },
            ],
            raw_score: None,
            latency_ms: 18,
            leaves_device: true,
        };
        let roundtrip: DecisionResponse =
            serde_json::from_str(&serde_json::to_string(&resp).unwrap()).unwrap();
        assert_eq!(roundtrip.label.as_deref(), Some("receipts"));
        assert_eq!(roundtrip.scores.len(), 2);
    }
}
