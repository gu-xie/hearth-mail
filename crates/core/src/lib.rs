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
pub use db::{
    delete_sender_rule_conn, extract_primary_sender_for_thread_conn,
    refile_inbox_threads_for_sender_rule_conn, resolve_visible_category_id_conn,
    restore_sender_rule_conn, upsert_sender_rule_conn, Database, METADATA_NEEDS_V4_RECLASSIFY,
};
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
    extract_email_domain, is_spam_category_ref, matches_sender_key, matches_subject_pattern,
    normalize_sender_key, Account, Category, DecisionRequest, DecisionResponse, DecisionTaskKind,
    DraftReplyMode, DraftRequest, DraftResponse, DraftSuggestionKind, DraftTone, EmailAddress,
    FetchedThread, HealthStatus, Label, LabelKind, LabelScore, MailProviderKind, Message,
    NetworkLogEntry, NetworkLogPurpose, OpKind, OpStatus, Operation, PrivacyBadge, PrivacyScope,
    ProviderHealth, SendResult, SenderBundlePref, SenderRule, SenderRuleSource,
    SiblingThreadSnapshot, SyncResult, Thread, UpsertSenderRule, UpsertSenderRuleOutcome,
    UserInitiatedSend, CLASSIFICATION_SOURCE_ALLOWLIST, CLASSIFICATION_SOURCE_FALLBACK,
    CLASSIFICATION_SOURCE_GMAIL_SPAM, CLASSIFICATION_SOURCE_MANUAL, CLASSIFICATION_SOURCE_MODEL,
    CLASSIFICATION_SOURCE_RULE, CLASSIFICATION_SOURCE_SENDER_RULE, GMAIL_SPAM_LABEL,
    IMPORTANT_CATEGORY_ID, IMPORTANT_CATEGORY_SLUG, NEEDS_REPLY_CATEGORY_ID,
    NEEDS_REPLY_CATEGORY_SLUG, NEWSLETTERS_CATEGORY_ID, NEWSLETTERS_CATEGORY_SLUG,
    NOTIFICATIONS_CATEGORY_ID, NOTIFICATIONS_CATEGORY_SLUG, PROMOTIONS_CATEGORY_ID,
    PROMOTIONS_CATEGORY_SLUG, RECEIPTS_CATEGORY_ID, RECEIPTS_CATEGORY_SLUG, SECURITY_CATEGORY_ID,
    SECURITY_CATEGORY_SLUG, SHIPPING_CATEGORY_ID, SHIPPING_CATEGORY_SLUG, SOCIAL_CATEGORY_ID,
    SOCIAL_CATEGORY_SLUG, SPAM_CATEGORY_ID, SPAM_CATEGORY_SLUG,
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

    #[test]
    fn draft_request_deserializes_legacy_and_mode_aware_payloads() {
        // Legacy payload omitting all new mode/recipient fields.
        let legacy: DraftRequest = serde_json::from_str(
            r#"{
                "request_id": "req-legacy",
                "account_id": "acc-1",
                "thread_id": "thr-1",
                "prompt": "Say thanks",
                "thread_context": "From: a@example.com",
                "tone": "concise"
            }"#,
        )
        .expect("legacy DraftRequest JSON must deserialize");
        assert_eq!(legacy.reply_mode, DraftReplyMode::Reply);
        assert!(legacy.to.is_empty());
        assert!(legacy.cc.is_empty());
        assert_eq!(legacy.subject, None);
        assert_eq!(legacy.self_address, None);

        // Explicit nulls default cleanly.
        let nulls: DraftRequest = serde_json::from_str(
            r#"{
                "request_id": "req-nulls",
                "account_id": "acc-1",
                "prompt": "",
                "reply_mode": null,
                "to": null,
                "cc": null,
                "subject": null,
                "self_address": null
            }"#,
        )
        .expect("null optional fields must deserialize to defaults");
        assert_eq!(nulls.reply_mode, DraftReplyMode::Reply);
        assert!(nulls.to.is_empty());
        assert!(nulls.cc.is_empty());

        // Accepts both snake_case `reply_all` and camelCase alias `replyAll`, plus `forward`.
        let reply_all_alias: DraftRequest = serde_json::from_str(
            r#"{
                "request_id": "req-ra",
                "account_id": "acc-1",
                "prompt": "",
                "reply_mode": "replyAll",
                "to": ["Alice <alice@example.com>"],
                "cc": ["Bob <bob@example.com>"],
                "subject": "Re: Launch",
                "self_address": "Me <me@example.com>"
            }"#,
        )
        .expect("replyAll alias must deserialize");
        assert_eq!(reply_all_alias.reply_mode, DraftReplyMode::ReplyAll);
        assert_eq!(reply_all_alias.to, vec!["Alice <alice@example.com>"]);
        assert_eq!(reply_all_alias.cc, vec!["Bob <bob@example.com>"]);
        assert_eq!(reply_all_alias.subject.as_deref(), Some("Re: Launch"));
        assert_eq!(
            reply_all_alias.self_address.as_deref(),
            Some("Me <me@example.com>")
        );

        let reply_all_snake: DraftRequest = serde_json::from_str(
            r#"{"request_id":"r1","account_id":"a1","reply_mode":"reply_all"}"#,
        )
        .expect("reply_all snake_case must deserialize");
        assert_eq!(reply_all_snake.reply_mode, DraftReplyMode::ReplyAll);

        let forward: DraftRequest = serde_json::from_str(
            r#"{"request_id":"r2","account_id":"a1","reply_mode":"forward"}"#,
        )
        .expect("forward must deserialize");
        assert_eq!(forward.reply_mode, DraftReplyMode::Forward);
        assert_eq!(forward.suggestion_kind, None);
        assert_eq!(forward.typed_prefix, None);
    }

    #[test]
    fn draft_suggestion_kind_and_compose_mode_roundtrip_and_backward_compat() {
        // Legacy payload omitting suggestion_kind and typed_prefix defaults both to None.
        let omitted: DraftRequest = serde_json::from_str(
            r#"{"request_id":"r-old","account_id":"a1","prompt":"Hi"}"#,
        )
        .expect("omitted fields must deserialize");
        assert_eq!(omitted.reply_mode, DraftReplyMode::Reply);
        assert_eq!(omitted.suggestion_kind, None);
        assert_eq!(omitted.typed_prefix, None);

        // Explicit nulls also deserialize to None.
        let nulls: DraftRequest = serde_json::from_str(
            r#"{
                "request_id": "r-null",
                "account_id": "a1",
                "suggestion_kind": null,
                "typed_prefix": null
            }"#,
        )
        .expect("null fields must deserialize");
        assert_eq!(nulls.suggestion_kind, None);
        assert_eq!(nulls.typed_prefix, None);

        // Compose mode + each DraftSuggestionKind serde round-trip.
        for (kind, wire) in [
            (DraftSuggestionKind::Manual, "manual"),
            (DraftSuggestionKind::InitialGhost, "initial_ghost"),
            (DraftSuggestionKind::ContinuationGhost, "continuation_ghost"),
        ] {
            let req = DraftRequest {
                request_id: format!("r-{wire}"),
                account_id: "a1".to_string(),
                reply_mode: DraftReplyMode::Compose,
                suggestion_kind: Some(kind),
                typed_prefix: Some("Thanks for sending ".to_string()),
                ..DraftRequest::default()
            };
            let val = serde_json::to_value(&req).expect("serialize DraftRequest");
            assert_eq!(val["reply_mode"], "compose");
            assert_eq!(val["suggestion_kind"], wire);
            assert_eq!(val["typed_prefix"], "Thanks for sending ");

            let decoded: DraftRequest =
                serde_json::from_value(val).expect("deserialize DraftRequest");
            assert_eq!(decoded, req);
        }
    }
}
