pub mod ai_http;
pub mod calendar;
pub mod config;
pub mod contact_index;
pub mod db;
pub mod db_crypto;
pub mod draft_attachments;
pub mod draft_sync;
pub mod error;
pub mod ics;
pub mod mime_builder;
pub mod outbox;
pub mod privacy;
pub mod profile_portability;
pub mod search;
pub mod secrets;
pub mod send_queue;
pub mod snippet;
pub mod sweep;
pub mod traits;
pub mod types;
pub mod unsubscribe;
pub mod verification_code;

pub use calendar::{
    sanitize_video_url, Calendar, CalendarAttendee, CalendarEvent, CalendarProviderKind,
    CreateCalendarEventRequest, CreateCalendarRequest, EventStatus, ImportIcsRequest,
    ImportIcsResult, ListCalendarEventsRequest, PrivateEventNote, RsvpStatus,
    UpdateCalendarEventRequest, UpdateCalendarRequest,
};
pub use sweep::{
    CommitSweepItem, CommitSweepRequest, CommitSweepResult, SweepBucket, SweepBucketKind,
    SweepPlan, SweepPlanRequest, SweepProtectedReason, SweepProtectedSummary, SweepRecipe,
    SweepRun, SweepRunItemRecord, SweepThreadPreview, SweepThreadSnapshot, UndoSweepResult,
    DEFAULT_SWEEP_HISTORY_LIMIT, MAX_SWEEP_THREADS_PER_PLAN,
};
pub use ics::{export_events_to_ics, extract_video_url, parse_ics_events, ParsedIcsEvent};
pub use config::{
    app_data_dir, classifier_profile_effective_url, classifier_profile_privacy_badge,
    default_config_path, draft_profile_effective_url, draft_profile_privacy_badge, load_config,
    load_or_default_config, normalize_notification_categories, parse_config, save_config,
    serialize_config, validate_caldav_server_url, validate_config, AccentHarmony, AppConfig,
    AppearanceConfig, CalDavAccountConfig, CalDavPreset, CalendarConfig, CalendarDefaultView,
    CalendarWeekStart, ClassifierCompareConfig, ClassifierConfig, ClassifierProfile,
    ClassifierProfileKind, ColorPalette, DraftProfile, DraftProfileKind, DraftingConfig,
    EmailPaper, GlassFrost, LayoutConfig, LayoutDensity, NotificationsConfig, OnboardingConfig,
    PaneLayoutMode, PaneStyle, PrivacyConfig, QuietHoursConfig, ReadingFont, ReadingMeasure,
    ReadingSpacing, SendingConfig, ThemeMode, TwoPaneAfterTriage, UpdatesConfig, WindowConfig,
    ALLOWED_SEND_DELAY_SECONDS, APP_SUPPORT_DIR_NAME, DEFAULT_ANTHROPIC_BASE_URL,
    DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_DECISION_MODEL, DEFAULT_GEMINI_OPENAI_BASE_URL,
    DEFAULT_OPENAI_API_V1_BASE_URL, DEFAULT_OPENAI_BASE_URL, DEFAULT_OPENAI_DECISION_MODEL,
    DEFAULT_SEND_DELAY_SECONDS, DEFAULT_TWO_PANE_EMAIL_ZOOM, MAX_SEND_DELAY_SECONDS,
    MAX_TWO_PANE_EMAIL_ZOOM, MIN_TWO_PANE_EMAIL_ZOOM,
};
pub use contact_index::{
    decayed_score_at, event_score_weight_ref, extract_name_tokens, has_bulk_headers,
    index_sent_message_conn, index_threads_conn, is_no_reply_address,
    load_contact_self_aliases_conn, normalize_email, prefix_upper_bound,
    recompute_contact_address_conn, sanitize_display_name, save_contact_self_aliases_conn,
    subtract_deleted_threads_conn, BackfillBatchResult, ContactEventRole, ContactIndexState,
    ContactMatchTier, ContactNameSource, ContactSearchRequest, ContactSource, ContactSuggestion,
    ForgottenContact, CONTACT_HALF_LIFE_DAYS, CONTACT_HALF_LIFE_SECS,
    CONTACT_MULTIPLIER_FROM_ACCOUNT, CONTACT_MULTIPLIER_OUTSIDE_SPACE,
    CONTACT_MULTIPLIER_SPACE_PEER, CONTACT_SCORE_REF_EPOCH, CONTACT_WEIGHT_CO_RECIPIENT,
    CONTACT_WEIGHT_RECEIVED_FROM, CONTACT_WEIGHT_SENT_CC_BCC, CONTACT_WEIGHT_SENT_TO,
    DEFAULT_CONTACT_BACKFILL_BATCH_SIZE, DEFAULT_CONTACT_SEARCH_LIMIT, MAX_CONTACT_SEARCH_LIMIT,
    METADATA_CONTACT_SELF_ALIASES,
};
pub use db::{
    delete_sender_rule_conn, detect_and_persist_account_tab_source_conn,
    extract_canonical_message_id, extract_canonical_message_id_str,
    extract_primary_sender_for_thread_conn, get_account_tab_source_conn,
    inspect_schema_version_in_conn, refile_inbox_threads_for_sender_rule_conn,
    repair_duplicate_messages_and_counts_tx, resolve_gmail_category_for_thread_conn,
    resolve_visible_category_id_conn, restore_sender_rule_conn, sent_backfill_metadata_key,
    set_account_tab_source_conn, upsert_sender_rule_conn, Database, LATEST_MIGRATION_VERSION,
    METADATA_ACTIVE_SPACE_ID, METADATA_DRAFT_SYNC_DISCLOSURE_SHOWN,
    METADATA_MESSAGE_COUNT_REPAIR_V1, METADATA_NEEDS_V4_RECLASSIFY, METADATA_NEEDS_V6_RECLASSIFY,
    METADATA_SENT_BACKFILL_DONE_PREFIX, METADATA_SNIPPET_CLEANUP_V1, METADATA_SNIPPET_CLEANUP_V2,
};
pub use db_crypto::{
    inspect_db_file, needs_encryption_migration, open_encrypted_db_for_background_helper,
    open_encrypted_db_for_background_helper_with_secrets, open_or_migrate_encrypted_db,
    open_or_migrate_encrypted_db_with_fault_hook, open_or_migrate_encrypted_db_with_secrets,
    reset_encrypted_database, reset_encrypted_database_with_secrets, sqlcipher_version,
    staging_path, DbFileState, DbKey, DbKeyStore, DbOpenStatus, DbUnlockError,
    EncryptedDbOpenResult, InMemoryDbKeyStore, KeyLookup, MigrationFaultPoint, MigrationPhase,
    MigrationProgress, SecretStoreDbKeyStore, DB_ENCRYPTION_KEY_SECRET_KEY,
    SQLITE_PLAINTEXT_HEADER,
};
pub use draft_attachments::{
    clone_draft_attachments, count_draft_attachments, delete_account_draft_attachments,
    delete_account_draft_attachments_in_conn, generate_inline_content_id, get_draft_attachment,
    get_draft_attachment_bytes, get_draft_attachment_bytes_batch,
    get_send_queue_attachment_counts, get_send_queue_attachment_counts_batch,
    insert_draft_attachment, list_draft_attachments, list_draft_attachments_by_ids,
    migrate_draft_attachments_account, reconcile_draft_attachments, release_draft_attachments,
    remove_draft_attachment, resolve_outgoing_attachments_by_ids, resolve_send_queue_attachments,
    sweep_orphan_draft_attachments, sweep_orphan_draft_attachments_at, sweep_startup_orphans,
    update_draft_attachment, DraftAttachmentBytes, DraftAttachmentInsert, DraftAttachmentRecord,
    DraftAttachmentUpdate, OrphanSweepSummary, SendQueueAttachmentCounts,
};
pub use draft_sync::{
    complete_draft_sync_disclosure, dismiss_account_draft_sync_notice,
    ensure_account_draft_sync_row, force_disable_account_draft_sync_in_conn, get_draft_sync_state,
    is_account_draft_sync_active, is_draft_sync_disclosure_shown, set_account_draft_sync,
    AccountDraftSyncOverride, AccountDraftSyncSetting, DraftSyncState,
};
pub use error::{HearthError, ProviderErrorKind, Result};
pub use mime_builder::{
    base64_decode_lenient, base64_encode_mime_wrapped, base64_encode_standard,
    base64url_encode_no_pad, build_rfc822_draft_message, build_rfc822_message,
    encode_rfc2047_b_words, encode_rfc5987_value, encoded_part_size, estimate_encoded_message_size,
    format_mime_filename_params, normalize_bare_content_id, sha256_bytes, sha256_hex,
    DraftMimeInput, OutboundMimeOptions, MAX_ATTACHMENT_COUNT, MAX_ENCODED_MESSAGE_BYTES,
    MESSAGE_HEADER_OVERHEAD_BYTES, PART_HEADER_OVERHEAD_BYTES, SIZE_DISPLAY_THRESHOLD_BYTES,
    SIZE_WARNING_THRESHOLD_BYTES,
};
pub use outbox::{
    begin_send_intent, compute_body_hash, count_in_flight_send_intents, get_send_intent,
    list_unresolved_send_intents, mark_send_intent_failed, mark_send_intent_sent,
    mark_send_intent_unknown, recover_stale_pending_send_intents, BeginSendIntentOutcome,
    NewSendIntent, SendIntent, SendIntentStatus,
};
pub use privacy::{classify_endpoint_privacy, offline_privacy_badge};
pub use profile_portability::{
    collect_referenced_keychain_items, export_settings_profile, import_settings_profile,
    reject_secret_fields_in_toml, ExportedSettingsProfile, PortableSettingsProfile,
    ProfilePortabilitySummary, PORTABLE_PROFILE_FILENAME, PORTABLE_PROFILE_FORMAT_VERSION,
};
pub use search::{
    compile_column_query, compile_text_query, extract_searchable_body, parse_search_date_bound,
    CompiledTextQuery,
};
pub use secrets::{
    caldav_password_secret_key, imap_password_secret_key, normalize_app_password, redact_secret,
    CachingSecretStore, InMemorySecretStore, KeychainSecretStore,
};
pub use send_queue::{
    cancel_scheduled_send, claim_due_send, claim_due_send_ex, claim_send_by_id,
    count_active_outbox, count_active_scheduled_sends, count_queued_sends, count_sending_sends,
    count_undo_window_queued_sends, earliest_upcoming_scheduled_due, edit_queued_send,
    enqueue_send, get_queued_send, get_queued_send_by_idempotency_key, list_active_outbox,
    list_due_queued, list_due_queued_one_per_account, list_due_queued_one_per_account_ex,
    list_queued_sends, list_scheduled_sends, list_undo_window_queued_sends, list_unknown_sends,
    mark_failed, mark_sent, mark_unknown, reconcile_sending_on_launch, requeue_with_backoff,
    reschedule_queued_send, restore_canceled_scheduled_send, retry_failed, undo_queued_send,
    ClaimDueSendOutcome, LaunchReconcileSummary, NewQueuedSend, QueuedSendPayload, SendQueueKind,
    SendQueueRow, SendQueueStatus, SendQueueStatusDetail, UndoQueuedSendOutcome,
    SCHEDULED_LATE_THRESHOLD_HOURS, SCHEDULED_SEND_MIN_LEAD_SECS,
};
pub use snippet::{
    build_snippet, decode_html_entities, extract_visible_text_from_html, sanitize_snippet_text,
    strip_css_blocks, MAX_SNIPPET_CHARS,
};
pub use traits::{DecisionProvider, DraftProvider, MailProvider, SecretStore};
pub use unsubscribe::{
    parse_unsubscribe_headers, validate_public_https_url, UnsubscribeInfo, UnsubscribeKind,
    UnsubscribeMailto,
};
pub use types::{
    all_imap_presets, extract_email_domain, gmail_category_label_to_category_id,
    gmail_category_label_to_slug, imap_preset_defaults, is_needs_reply_category_ref,
    is_spam_category_ref, is_top_level_tab_ref, is_updates_sub_category_ref, matches_sender_key,
    matches_subject_pattern, normalize_sender_key, resolve_latest_gmail_category_from_messages,
    Account, AccountTabSource, AttachmentInfo, Category, CategoryKind, CreateSmartRuleRequest,
    CreateSpaceRequest, DecisionAttachment, DecisionRequest, DecisionResponse, DecisionTaskKind,
    DraftReplyMode, DraftRequest, DraftResponse, DraftSuggestionKind, DraftTone, EmailAddress,
    FetchedThread, HealthStatus, ImapAccountConfig, ImapConnectionParams, ImapConnectionTestResult,
    ImapDiscoveredFolders, ImapPreset, ImapPresetDefaults, ImapTestStep, ImapTestStepResult,
    ImapTlsMode, Label, LabelKind, LabelScore, MailProviderKind, Message, MultiDecisionAnswer,
    MultiDecisionQuestion, MultiDecisionRequest, MultiDecisionResponse, NetworkLogEntry,
    NetworkLogPurpose, OpKind, OpStatus, Operation, OutgoingAttachment, PrivacyBadge, PrivacyScope,
    ProviderHealth, SendResult, SenderBundlePref, SenderRule, SenderRuleSource,
    SiblingThreadSnapshot, SmartRule, Space, SpaceColorPreset, SyncResult, Thread,
    ThreadClassificationUpdate, ThreadDecisionSignals, UpdateSmartRuleRequest, UpdateSpaceRequest,
    UpsertSenderRule, UpsertSenderRuleOutcome, UserInitiatedSend,
    CLASSIFICATION_SOURCE_BULK_GUARD, CLASSIFICATION_SOURCE_FALLBACK,
    CLASSIFICATION_SOURCE_GMAIL_CATEGORY,
    CLASSIFICATION_SOURCE_GMAIL_SPAM, CLASSIFICATION_SOURCE_MANUAL, CLASSIFICATION_SOURCE_MODEL,
    CLASSIFICATION_SOURCE_REPLIED, CLASSIFICATION_SOURCE_RULE, CLASSIFICATION_SOURCE_SENDER_RULE,
    FORUMS_CATEGORY_ID,
    FORUMS_CATEGORY_SLUG, GMAIL_CATEGORY_FORUMS, GMAIL_CATEGORY_LABELS, GMAIL_CATEGORY_PERSONAL,
    GMAIL_CATEGORY_PROMOTIONS, GMAIL_CATEGORY_SOCIAL, GMAIL_CATEGORY_UPDATES, GMAIL_SPAM_LABEL,
    IMPORTANT_CATEGORY_ID, IMPORTANT_CATEGORY_SLUG, NEEDS_REPLY_CATEGORY_ID,
    NEEDS_REPLY_CATEGORY_SLUG, NEWSLETTERS_CATEGORY_ID, NEWSLETTERS_CATEGORY_SLUG,
    NOTIFICATIONS_CATEGORY_ID, NOTIFICATIONS_CATEGORY_SLUG, PRIMARY_CATEGORY_ID,
    PRIMARY_CATEGORY_SLUG, PROMOTIONS_CATEGORY_ID, PROMOTIONS_CATEGORY_SLUG, RECEIPTS_CATEGORY_ID,
    RECEIPTS_CATEGORY_SLUG, SECURITY_CATEGORY_ID, SECURITY_CATEGORY_SLUG, SHIPPING_CATEGORY_ID,
    SHIPPING_CATEGORY_SLUG, SOCIAL_CATEGORY_ID, SOCIAL_CATEGORY_SLUG, SPAM_CATEGORY_ID,
    SPAM_CATEGORY_SLUG, TOP_LEVEL_TAB_SLUGS, UPDATES_CATEGORY_ID, UPDATES_CATEGORY_SLUG,
    UPDATES_SUB_CATEGORY_SLUGS,
};
pub use verification_code::{
    extract_text_for_otp_from_html, extract_verification_code, ExtractedVerificationCode,
    VERIFICATION_CODE_PHISHING_SUPPRESS_THRESHOLD,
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

    #[test]
    fn imap_presets_match_spec_and_redacted_debug_hides_app_password() {
        let gmail = imap_preset_defaults(ImapPreset::Gmail).unwrap();
        assert_eq!(gmail.imap_host, "imap.gmail.com");
        assert_eq!(gmail.imap_port, 993);
        assert_eq!(gmail.imap_tls_mode, ImapTlsMode::Tls);
        assert_eq!(gmail.smtp_host, "smtp.gmail.com");
        assert_eq!(gmail.smtp_port, 465);
        assert_eq!(gmail.smtp_tls_mode, ImapTlsMode::Tls);
        assert_eq!(gmail.smtp_fallback_port, Some(587));
        assert_eq!(gmail.smtp_fallback_tls_mode, Some(ImapTlsMode::StartTls));

        let ws = imap_preset_defaults(ImapPreset::GoogleWorkspace).unwrap();
        assert_eq!(ws.imap_host, "imap.gmail.com");
        assert_eq!(ws.smtp_host, "smtp.gmail.com");
        assert!(ImapPreset::Gmail.is_google());
        assert!(ImapPreset::GoogleWorkspace.is_google());
        assert!(!ImapPreset::Icloud.is_google());

        let icloud = imap_preset_defaults(ImapPreset::Icloud).unwrap();
        assert_eq!(icloud.imap_host, "imap.mail.me.com");
        assert_eq!(icloud.imap_port, 993);
        assert_eq!(icloud.imap_tls_mode, ImapTlsMode::Tls);
        assert_eq!(icloud.smtp_host, "smtp.mail.me.com");
        assert_eq!(icloud.smtp_port, 587);
        assert_eq!(icloud.smtp_tls_mode, ImapTlsMode::StartTls);

        let fastmail = imap_preset_defaults(ImapPreset::Fastmail).unwrap();
        assert_eq!(fastmail.imap_host, "imap.fastmail.com");
        assert_eq!(fastmail.imap_port, 993);
        assert_eq!(fastmail.smtp_host, "smtp.fastmail.com");
        assert_eq!(fastmail.smtp_port, 465);
        assert_eq!(fastmail.smtp_fallback_port, Some(587));

        let yahoo = imap_preset_defaults(ImapPreset::Yahoo).unwrap();
        assert_eq!(yahoo.imap_host, "imap.mail.yahoo.com");
        assert_eq!(yahoo.imap_port, 993);
        assert_eq!(yahoo.smtp_host, "smtp.mail.yahoo.com");
        assert_eq!(yahoo.smtp_port, 465);
        assert_eq!(yahoo.smtp_fallback_port, Some(587));

        assert!(imap_preset_defaults(ImapPreset::Other).is_none());
        assert_eq!(all_imap_presets().len(), 5);
        assert!(ImapTlsMode::parse("none").is_none());
        assert!(serde_json::from_str::<ImapTlsMode>("\"plain\"").is_err());

        // Verify exact IPC serde wire strings match src/contracts/types.ts.
        assert_eq!(serde_json::to_string(&ImapTlsMode::Tls).unwrap(), "\"tls\"");
        assert_eq!(
            serde_json::to_string(&ImapTlsMode::StartTls).unwrap(),
            "\"starttls\""
        );
        assert_eq!(
            serde_json::from_str::<ImapTlsMode>("\"tls\"").unwrap(),
            ImapTlsMode::Tls
        );
        assert_eq!(
            serde_json::from_str::<ImapTlsMode>("\"starttls\"").unwrap(),
            ImapTlsMode::StartTls
        );
        assert_eq!(
            serde_json::to_string(&ImapPreset::GoogleWorkspace).unwrap(),
            "\"google_workspace\""
        );
        assert_eq!(
            serde_json::to_string(&ImapTestStep::SmtpAuth).unwrap(),
            "\"smtp_auth\""
        );
        assert_eq!(
            serde_json::to_string(&MailProviderKind::Imap).unwrap(),
            "\"imap\""
        );

        let params = ImapConnectionParams {
            preset: ImapPreset::Gmail,
            email: "synthetic@example.test".to_string(),
            username: None,
            display_name: None,
            app_password: "synthetic-super-secret-pass".to_string(),
            imap_host: None,
            imap_port: None,
            imap_tls_mode: None,
            smtp_host: None,
            smtp_port: None,
            smtp_tls_mode: None,
        };
        let dbg = format!("{params:?}");
        assert!(!dbg.contains("synthetic-super-secret-pass"));
        assert!(dbg.contains("[REDACTED]"));
    }
}
