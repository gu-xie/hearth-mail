use super::*;
use std::sync::Arc;

use chrono::Utc;
use hearth_core::*;

use crate::commands::settings::guard_provider_secret_key;
use crate::state::AppState;
use crate::storage;

#[tokio::test]
async fn contact_index_integrates_with_sync_send_ops_delete_and_commands() {
    let dir = std::env::temp_dir().join(format!("hearth-contact-int-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
    let sink = Arc::new(RecordingEventSink::default());

    let now = Utc::now();
    let acct = hearth_core::Account {
        id: "acc-work".to_string(),
        provider: MailProviderKind::Gmail,
        email: "alex.work@example.com".to_string(),
        display_name: Some("Alex Work".to_string()),
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: None,
        created_at: now,
        updated_at: now,
    };
    storage::upsert_account(&state.db, &acct).unwrap();

    // 1. Sync upsert indexes incoming sender + co-recipient automatically.
    let ft = FetchedThread {
        thread: hearth_core::Thread {
            id: "thr-sync-1".to_string(),
            account_id: "acc-work".to_string(),
            provider_thread_id: "pthr-sync-1".to_string(),
            subject: "Roadmap sync".to_string(),
            snippet: "Let us meet".to_string(),
            participants: vec![],
            category_id: None,
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: false,
            needs_reply_source: None,
            is_unread: true,
            is_starred: false,
            is_archived: false,
            is_trashed: false,
            snoozed_until: None,
            last_message_at: now,
            message_count: 1,
            label_ids: vec!["INBOX".to_string()],
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: "acc-work:pm-sync-1".to_string(),
            thread_id: "thr-sync-1".to_string(),
            account_id: "acc-work".to_string(),
            provider_message_id: "pm-sync-1".to_string(),
            from_addr: EmailAddress {
                name: Some("Clara Stone".to_string()),
                email: "clara.stone@example.com".to_string(),
            },
            to_addrs: vec![
                EmailAddress {
                    name: None,
                    email: "alex.work@example.com".to_string(),
                },
                EmailAddress {
                    name: Some("Caleb Reed".to_string()),
                    email: "caleb.reed@example.com".to_string(),
                },
            ],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: "Roadmap sync".to_string(),
            snippet: "Let us meet".to_string(),
            body_text: Some("Let us meet tomorrow.".to_string()),
            body_html: None,
            sent_at: now,
            is_unread: true,
            is_draft: false,
            has_attachments: false,
            headers_json: None,
            label_ids: vec!["INBOX".to_string()],
            created_at: now,
        }],
        labels: vec![],
    };
    storage::upsert_fetched_threads(&state.db, &[ft], &[]).unwrap();

    let hits = search_contacts_with_state(
        &state,
        ContactSearchRequest {
            query: "clara".to_string(),
            from_account_id: "acc-work".to_string(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].email, "clara.stone@example.com");

    let co_hits = search_contacts_with_state(
        &state,
        ContactSearchRequest {
            query: "caleb".to_string(),
            from_account_id: "acc-work".to_string(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(co_hits.len(), 1);
    assert_eq!(co_hits[0].email, "caleb.reed@example.com");

    // 2. Marking thread as Trash via ops subtracts contacts; Undo restores them.
    let trash_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-work".to_string(),
            thread_id: "thr-sync-1".to_string(),
            message_id: None,
            kind: OpKind::Trash,
            payload_json: None,
        },
    )
    .unwrap();
    assert!(search_contacts_with_state(
        &state,
        ContactSearchRequest {
            query: "clara".to_string(),
            from_account_id: "acc-work".to_string(),
            ..Default::default()
        },
    )
    .unwrap()
    .is_empty());

    undo_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        trash_op.id,
    )
    .unwrap();
    assert_eq!(
        search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "clara".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
        .len(),
        1
    );

    // 3. Marking thread as Spam subtracts contacts; UnmarkSpam restores them.
    enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-work".to_string(),
            thread_id: "thr-sync-1".to_string(),
            message_id: None,
            kind: OpKind::MarkSpam,
            payload_json: None,
        },
    )
    .unwrap();
    assert!(search_contacts_with_state(
        &state,
        ContactSearchRequest {
            query: "clara".to_string(),
            from_account_id: "acc-work".to_string(),
            ..Default::default()
        },
    )
    .unwrap()
    .is_empty());

    enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-work".to_string(),
            thread_id: "thr-sync-1".to_string(),
            message_id: None,
            kind: OpKind::UnmarkSpam,
            payload_json: None,
        },
    )
    .unwrap();
    assert_eq!(
        search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "clara".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
        .len(),
        1
    );

    // 4. Deleting the thread via sync subtracts its contacts cleanly.
    storage::upsert_fetched_threads(&state.db, &[], &["pthr-sync-1".to_string()]).unwrap();
    assert!(search_contacts_with_state(
        &state,
        ContactSearchRequest {
            query: "clara".to_string(),
            from_account_id: "acc-work".to_string(),
            ..Default::default()
        },
    )
    .unwrap()
    .is_empty());

    // 5. Successful send_message immediately indexes To, Cc, and Bcc recipients.
    let send_res = send_message_with_sink(
        &state,
        sink.as_ref(),
        SendMessageRequest {
            account_id: "acc-work".to_string(),
            to: vec![EmailAddress {
                name: Some("Nora Quinn".to_string()),
                email: "nora.quinn@example.com".to_string(),
            }],
            cc: vec![EmailAddress {
                name: Some("Owen Ross".to_string()),
                email: "owen.ross@example.com".to_string(),
            }],
            bcc: vec![EmailAddress {
                name: Some("Priya Shah".to_string()),
                email: "priya.shah@example.com".to_string(),
            }],
            subject: "Quarterly plan".to_string(),
            body_text: "Sharing the plan.".to_string(),
            body_html: None,
            in_reply_to_message_id: None,
            thread_id: None,
            user_confirmed_send: true,
            attachment_ids: vec![],
            gmail_draft_id: None,
        },
        Some("idem-contact-send-1".to_string()),
    )
    .await
    .unwrap();
    assert!(!send_res.provider_message_id.is_empty());

    for (q, expected) in [
        ("nora", "nora.quinn@example.com"),
        ("owen", "owen.ross@example.com"),
        ("priya", "priya.shah@example.com"),
    ] {
        let found = search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: q.to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].email, expected);
    }

    // 6. Forget / list_forgotten / restore / self-aliases / backfill status commands work.
    assert!(forget_contact_with_state(&state, "nora.quinn@example.com".to_string()).unwrap());
    let forgotten = list_forgotten_contacts_with_state(&state).unwrap();
    assert_eq!(forgotten.len(), 1);
    assert_eq!(forgotten[0].email, "nora.quinn@example.com");
    assert!(restore_contact_with_state(&state, "nora.quinn@example.com".to_string()).unwrap());
    assert!(list_forgotten_contacts_with_state(&state).unwrap().is_empty());

    let aliases = set_contact_self_aliases_with_state(
        &state,
        vec!["owen.ross@example.com".to_string()],
    )
    .unwrap();
    assert_eq!(aliases, vec!["owen.ross@example.com"]);
    assert!(search_contacts_with_state(
        &state,
        ContactSearchRequest {
            query: "owen".to_string(),
            from_account_id: "acc-work".to_string(),
            ..Default::default()
        },
    )
    .unwrap()
    .is_empty());

    run_contact_backfill_background(&state).await;
    let states = get_contact_index_status_with_state(&state).unwrap();
    assert!(states.iter().any(|s| s.account_id == "acc-work" && s.backfill_complete));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn contact_index_operations_add_no_network_logs_and_emit_no_addresses_in_app_logs() {
    use std::fmt::Write as _;
    use std::sync::Mutex as StdMutex;
    use tracing::field::{Field, Visit};
    use tracing::span::{Attributes, Id, Record};
    use tracing::{Event, Metadata, Subscriber};

    struct CapturingSubscriber {
        lines: Arc<StdMutex<Vec<String>>>,
    }
    struct StringVisitor(String);
    impl Visit for StringVisitor {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            let _ = write!(self.0, "{}={:?} ", field.name(), value);
        }
        fn record_str(&mut self, field: &Field, value: &str) {
            let _ = write!(self.0, "{}={} ", field.name(), value);
        }
    }
    impl Subscriber for CapturingSubscriber {
        fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _span: &Attributes<'_>) -> Id {
            Id::from_u64(1)
        }
        fn record(&self, _span: &Id, _values: &Record<'_>) {}
        fn record_follows_from(&self, _span: &Id, _follows: &Id) {}
        fn event(&self, event: &Event<'_>) {
            let mut v = StringVisitor(String::new());
            event.record(&mut v);
            if let Ok(mut guard) = self.lines.lock() {
                guard.push(v.0);
            }
        }
        fn enter(&self, _span: &Id) {}
        fn exit(&self, _span: &Id) {}
    }

    let dir =
        std::env::temp_dir().join(format!("hearth-contact-privacy-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    let now = Utc::now();

    let canary_email = "canary.secret.person@example.com";
    let canary_name = "Canary Secretperson";
    let canary_query = "canary.sec";
    let self_email = "owner.private@example.com";

    let acct = hearth_core::Account {
        id: "acc-priv".to_string(),
        provider: MailProviderKind::Gmail,
        email: self_email.to_string(),
        display_name: None,
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: None,
        created_at: now,
        updated_at: now,
    };
    storage::upsert_account(&state.db, &acct).unwrap();

    let ft = FetchedThread {
        thread: hearth_core::Thread {
            id: "thr-priv-1".to_string(),
            account_id: "acc-priv".to_string(),
            provider_thread_id: "pthr-priv-1".to_string(),
            subject: "Hello".to_string(),
            snippet: "Hi".to_string(),
            participants: vec![],
            category_id: None,
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: false,
            needs_reply_source: None,
            is_unread: false,
            is_starred: false,
            is_archived: false,
            is_trashed: false,
            snoozed_until: None,
            last_message_at: now,
            message_count: 1,
            label_ids: vec!["INBOX".to_string()],
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: "acc-priv:pm-priv-1".to_string(),
            thread_id: "thr-priv-1".to_string(),
            account_id: "acc-priv".to_string(),
            provider_message_id: "pm-priv-1".to_string(),
            from_addr: EmailAddress {
                name: Some(canary_name.to_string()),
                email: canary_email.to_string(),
            },
            to_addrs: vec![EmailAddress {
                name: None,
                email: self_email.to_string(),
            }],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: "Hello".to_string(),
            snippet: "Hi".to_string(),
            body_text: None,
            body_html: None,
            sent_at: now,
            is_unread: false,
            is_draft: false,
            has_attachments: false,
            headers_json: None,
            label_ids: vec!["INBOX".to_string()],
            created_at: now,
        }],
        labels: vec![],
    };

    let captured = Arc::new(StdMutex::new(Vec::<String>::new()));
    let dispatch = tracing::Dispatch::new(CapturingSubscriber {
        lines: Arc::clone(&captured),
    });

    let before_net_logs = state.db.list_network_log(100).unwrap().len();
    assert_eq!(before_net_logs, 0);

    tracing::dispatcher::with_default(&dispatch, || {
        storage::upsert_fetched_threads(&state.db, &[ft], &[]).unwrap();
        let _ = state.db.run_contact_backfill_to_completion(500).unwrap();
        let hits = search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: canary_query.to_string(),
                from_account_id: "acc-priv".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].email, canary_email);

        assert!(forget_contact_with_state(&state, canary_email.to_string()).unwrap());
        let _ = list_forgotten_contacts_with_state(&state).unwrap();
        assert!(restore_contact_with_state(&state, canary_email.to_string()).unwrap());
        let _ = set_contact_self_aliases_with_state(
            &state,
            vec!["alias.private@example.com".to_string()],
        )
        .unwrap();
    });

    // Also run the async background backfill under the subscriber.
    let bg_guard = tracing::dispatcher::set_default(&dispatch);
    state.db.reset_contact_backfill_cursor("acc-priv").unwrap();
    run_contact_backfill_background(&state).await;
    drop(bg_guard);

    // AC 10a: Zero network_log rows added.
    let after_net_logs = state.db.list_network_log(100).unwrap();
    assert!(
        after_net_logs.is_empty(),
        "contact operations must never write to network_log"
    );

    // AC 10b: Zero email addresses, display names, or query strings in captured logs.
    let all_logs = captured.lock().unwrap().join("\n").to_lowercase();
    for forbidden in [
        canary_email,
        "canary.secret",
        "canary secretperson",
        canary_query,
        self_email,
        "alias.private@example.com",
        "@example.com",
    ] {
        assert!(
            !all_logs.contains(forbidden),
            "app logs must never contain contact data (matched '{forbidden}')"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn provider_secret_guard_rejects_db_encryption_key_and_recovery_manifest() {
    assert!(guard_provider_secret_key(hearth_core::DB_ENCRYPTION_KEY_SECRET_KEY).is_err());
    assert!(guard_provider_secret_key("hearth.db.backup").is_err());
    assert!(
        guard_provider_secret_key(crate::state::ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY).is_err()
    );
    assert!(guard_provider_secret_key("hearth.jev").is_ok());
    assert!(guard_provider_secret_key("hearth.openai").is_ok());
}
