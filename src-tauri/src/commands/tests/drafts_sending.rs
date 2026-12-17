use super::*;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use hearth_core::*;
use hearth_mail_gmail::{GmailConfig, GmailOAuthClientKind, GmailProvider, OAuthTokens};
use tokio::net::TcpListener;

use crate::fake_provider::DEMO_WORK_ACCOUNT_ID;
use crate::state::AppState;
use crate::storage;

#[test]
fn classifies_pre_accept_vs_ambiguous_send_errors() {
    assert!(is_definitive_pre_accept_send_error(
        &HearthError::ExplicitSendConfirmationRequired
    ));
    assert!(is_definitive_pre_accept_send_error(&HearthError::Config(
        "missing recipient".to_string()
    )));
    // SMTP permanent 5xx replies are definitive failures (AC 54)
    let smtp_552 = HearthError::Provider {
        provider: "imap".to_string(),
        message: "SMTP DATA failed (552): 5.3.4 Message size exceeds fixed maximum message size"
            .to_string(),
    };
    assert!(is_definitive_pre_accept_send_error(&smtp_552));
    assert_eq!(
        classify_send_failure_code(Some(&smtp_552), &smtp_552.to_string()),
        "size_limit"
    );
    let smtp_554_blocked = HearthError::Provider {
        provider: "imap".to_string(),
        message: "SMTP DATA failed (554): 5.7.1 Illegal Attachment rejected".to_string(),
    };
    assert!(is_definitive_pre_accept_send_error(&smtp_554_blocked));
    assert_eq!(
        classify_send_failure_code(Some(&smtp_554_blocked), &smtp_554_blocked.to_string()),
        "blocked_type"
    );
    let gmail_413 = HearthError::Provider {
        provider: "gmail".to_string(),
        message: "Gmail messages.send HTTP 413: Message size exceeded".to_string(),
    };
    assert!(is_definitive_pre_accept_send_error(&gmail_413));
    assert_eq!(
        classify_send_failure_code(Some(&gmail_413), &gmail_413.to_string()),
        "size_limit"
    );
    let gmail_blocked = HearthError::Provider {
        provider: "gmail".to_string(),
        message: "Gmail messages.send HTTP 400: blocked for security reasons".to_string(),
    };
    assert_eq!(
        classify_send_failure_code(Some(&gmail_blocked), &gmail_blocked.to_string()),
        "blocked_type"
    );
    // Transient SMTP 4xx is NOT a definitive pre-accept failure
    assert!(!is_definitive_pre_accept_send_error(&HearthError::Provider {
        provider: "imap".to_string(),
        message: "SMTP DATA failed (451): 4.3.0 Temporary local problem".to_string(),
    }));
    assert!(is_definitive_pre_accept_send_error(&HearthError::Provider {
        provider: "gmail".to_string(),
        message: "Gmail API returned HTTP 400: Invalid To header".to_string(),
    }));
    assert!(!is_definitive_pre_accept_send_error(
        &HearthError::Provider {
            provider: "gmail".to_string(),
            message: "Gmail API returned HTTP 408: Request Timeout".to_string(),
        }
    ));
    assert!(!is_definitive_pre_accept_send_error(
        &HearthError::Provider {
            provider: "gmail".to_string(),
            message: "Gmail API returned HTTP 503".to_string(),
        }
    ));
    assert!(!is_definitive_pre_accept_send_error(
        &HearthError::Provider {
            provider: "gmail".to_string(),
            message: "request error: connection timed out".to_string(),
        }
    ));
    assert!(!is_definitive_pre_accept_send_error(
        &HearthError::Serialization(
            "invalid Gmail messages.send response: eof".to_string()
        )
    ));
}

#[tokio::test]
async fn send_message_with_sink_deduplicates_by_idempotency_key_and_blocks_unknown() {
    let dir = std::env::temp_dir().join(format!("hearth-cmd-test-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
    let sink = NoopEventSink;

    let first = send_message_with_sink(
        &state,
        &sink,
        sample_send_request(DEMO_WORK_ACCOUNT_ID),
        Some("idem-1".to_string()),
    )
    .await
    .expect("first send succeeds");
    assert_eq!(state.fake_provider.sent_count(), 1);

    // Re-invoking with the same idempotency_key returns the original result without re-sending.
    let second = send_message_with_sink(
        &state,
        &sink,
        sample_send_request(DEMO_WORK_ACCOUNT_ID),
        Some("idem-1".to_string()),
    )
    .await
    .expect("duplicate send returns prior sent result");
    assert_eq!(second.provider_message_id, first.provider_message_id);
    assert_eq!(state.fake_provider.sent_count(), 1);

    // An existing unknown intent blocks duplicate sends with an actionable message.
    begin_send_intent(
        &state.db,
        NewSendIntent {
            idempotency_key: "idem-unknown".to_string(),
            account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
            thread_id: None,
            to: vec![],
            cc: vec![],
            subject: "Safety check".to_string(),
            body_hash: "abc".to_string(),
        },
    )
    .unwrap();
    mark_send_intent_unknown(&state.db, "idem-unknown", "timed out").unwrap();

    let blocked = send_message_with_sink(
        &state,
        &sink,
        sample_send_request(DEMO_WORK_ACCOUNT_ID),
        Some("idem-unknown".to_string()),
    )
    .await
    .expect_err("unknown intent must block duplicate send");
    assert!(blocked.contains("Check Sent before retrying"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn check_send_intent_queries_gmail_and_updates_status() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        for idx in 0..2 {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut stream).await;
            let body = if idx == 0 {
                r#"{"messages":[{"id":"gmail-confirmed-1","threadId":"thr-1"}]}"#
            } else {
                r#"{"resultSizeEstimate":0}"#
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-check-sent-{}", uuid::Uuid::new_v4()));
    let secrets = Arc::new(InMemorySecretStore::new());
    let tokens = OAuthTokens {
        access_token: "tok".to_string(),
        refresh_token: None,
        token_type: "Bearer".to_string(),
        scope: None,
        expires_at: None,
        client_kind: GmailOAuthClientKind::default(),
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail", &tokens).unwrap();

    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{addr}"),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-gmail".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();

    for key in ["key-found", "key-missing"] {
        begin_send_intent(
            &state.db,
            NewSendIntent {
                idempotency_key: key.to_string(),
                account_id: "acc-gmail".to_string(),
                thread_id: None,
                to: vec![],
                cc: vec![],
                subject: "Subj".to_string(),
                body_hash: "hash".to_string(),
            },
        )
        .unwrap();
        mark_send_intent_unknown(&state.db, key, "timeout").unwrap();
    }

    let found = check_send_intent_with_state(&state, "key-found".to_string())
        .await
        .unwrap();
    assert!(found.found_in_sent);
    assert_eq!(found.status, SendIntentStatus::Sent);
    assert_eq!(
        found.provider_message_id.as_deref(),
        Some("gmail-confirmed-1")
    );

    let missing = check_send_intent_with_state(&state, "key-missing".to_string())
        .await
        .unwrap();
    assert!(!missing.found_in_sent);
    assert_eq!(missing.status, SendIntentStatus::Failed);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn generate_draft_with_sink_passes_mode_recipients_and_resolves_self_address() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured_bodies = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let captured_srv = Arc::clone(&captured_bodies);

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            if let Some(raw) = read_full_http_request(&mut stream).await {
                if let Some((_, body)) = raw.split_once("\r\n\r\n") {
                    captured_srv.lock().unwrap().push(body.to_string());
                }
            }
            let resp_body = r#"{"choices":[{"message":{"content":"Sounds good everyone, let's ship Friday."}}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-draft-cmd-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.drafting.active = "local".to_string();
    cfg.drafting.profiles.insert(
        "local".to_string(),
        hearth_core::DraftProfile {
            kind: hearth_core::DraftProfileKind::OpenaiCompatible,
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("qwen2.5:7b".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    seed_test_account_and_threads(&state);

    let sink = RecordingEventSink::default();
    let resp = generate_draft_with_sink(
        &state,
        &sink,
        DraftRequest {
            request_id: "req-cmd-ra".to_string(),
            account_id: "acc-1".to_string(),
            thread_id: Some("thr-cat-1".to_string()),
            prompt: String::new(),
            thread_context: Some("From: alice@example.com\nCan we ship Friday?".to_string()),
            tone: Some(hearth_core::DraftTone::Concise),
            reply_mode: hearth_core::DraftReplyMode::ReplyAll,
            to: vec!["Alice <alice@example.com>".to_string()],
            cc: vec!["Team <team@example.com>".to_string()],
            subject: Some("Re: Release".to_string()),
            self_address: None,
            category: None,
            ..DraftRequest::default()
        },
    )
    .await
    .expect("generate_draft_with_sink succeeds");

    assert_eq!(resp.body_text, "Sounds good everyone, let's ship Friday.");

    let bodies = captured_bodies.lock().unwrap();
    assert_eq!(bodies.len(), 1);
    let payload: serde_json::Value = serde_json::from_str(&bodies[0]).unwrap();
    let system_msg = payload["messages"][0]["content"].as_str().unwrap();
    let user_msg = payload["messages"][1]["content"].as_str().unwrap();
    assert!(system_msg.contains("Action: Reply All."));
    assert!(system_msg.contains("decisive, action-oriented"));
    assert!(user_msg.contains("Action: Reply All"));
    assert!(user_msg.contains("Category: Needs Reply"));
    assert!(user_msg.contains("To: Alice <alice@example.com>"));
    assert!(user_msg.contains("Cc: Team <team@example.com>"));
    assert!(user_msg.contains("Subject: Re: Release"));
    // Account "acc-1" from seed_test_account_and_threads resolves self_address automatically.
    assert!(user_msg.contains("From: "));
    assert_eq!(payload["max_tokens"], 240);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn draft_cancel_registry_raii_cleanup_pre_cancel_and_duplicate_id() {
    let registry = crate::state::DraftCancelRegistry::default();

    // 1) Normal registration + RAII drop cleanup.
    {
        let (_rx, _guard) = registry.register("req-1").expect("register req-1");
        assert_eq!(registry.in_flight_count(), 1);
    }
    assert_eq!(registry.in_flight_count(), 0);

    // 2) Pre-cancel before registration returns None and consumes the pre-cancel entry.
    registry.cancel("req-pre");
    assert_eq!(registry.pre_cancelled_count(), 1);
    assert!(registry.register("req-pre").is_none());
    assert_eq!(registry.pre_cancelled_count(), 0);
    assert_eq!(registry.in_flight_count(), 0);

    // 3) Duplicate registration cancels old receiver, and dropping old guard does not remove new entry.
    let (mut rx1, guard1) = registry.register("req-dup").expect("first register");
    let (mut rx2, guard2) = registry.register("req-dup").expect("second register");
    assert!(rx1.try_recv().is_ok(), "old receiver must be signalled");
    drop(guard1);
    assert_eq!(registry.in_flight_count(), 1);
    assert!(rx2.try_recv().is_err(), "new receiver must remain pending");
    registry.cancel("req-dup");
    assert!(rx2.try_recv().is_ok(), "new receiver must be cancelled");
    drop(guard2);
    assert_eq!(registry.in_flight_count(), 0);

    // 4) Pre-cancel queue stays bounded at 64 entries.
    for i in 0..80 {
        registry.cancel(&format!("req-bound-{i}"));
    }
    assert_eq!(registry.pre_cancelled_count(), 64);
}

#[tokio::test]
async fn cancel_draft_request_aborts_in_flight_http_and_prevents_pre_cancelled_call() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel::<()>();
    let accepted_tx = Arc::new(std::sync::Mutex::new(Some(accepted_tx)));

    let hits_clone = Arc::clone(&hits);
    let accepted_tx_clone = Arc::clone(&accepted_tx);
    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            if let Some(tx) = accepted_tx_clone.lock().unwrap().take() {
                let _ = tx.send(());
            }
            // Stall deliberately without sending response until client drops connection.
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                tokio::time::sleep(Duration::from_secs(10)).await;
            });
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-cancel-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.drafting.active = "local".to_string();
    cfg.drafting.timeout_ms = 10_000;
    cfg.drafting.profiles.insert(
        "local".to_string(),
        hearth_core::DraftProfile {
            kind: hearth_core::DraftProfileKind::OpenaiCompatible,
            base_url: Some(format!("http://{addr}/v1")),
            model: Some("qwen4-35b-q4".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    let sink = RecordingEventSink::default();

    // 1) Pre-cancel prevents any HTTP call from being made.
    cancel_draft_request_with_state(&state, "req-precancel".to_string()).unwrap();
    let pre_err = generate_draft_with_sink(
        &state,
        &sink,
        DraftRequest {
            request_id: "req-precancel".to_string(),
            account_id: "acc-1".to_string(),
            thread_context: Some("Can we meet Friday?".to_string()),
            ..DraftRequest::default()
        },
    )
    .await
    .expect_err("pre-cancelled request must fail immediately");
    assert_eq!(pre_err, "draft request cancelled");
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    assert_eq!(state.draft_cancels.in_flight_count(), 0);

    // 2) Active cancel aborts in-flight HTTP call promptly and cleans up registry.
    let state_bg = state.clone();
    let draft_task = tokio::spawn(async move {
        let sink_bg = RecordingEventSink::default();
        generate_draft_with_sink(
            &state_bg,
            &sink_bg,
            DraftRequest {
                request_id: "req-inflight".to_string(),
                account_id: "acc-1".to_string(),
                thread_context: Some("Please review the Q4 slides.".to_string()),
                ..DraftRequest::default()
            },
        )
        .await
    });

    // Wait until the server actually accepted the HTTP request.
    tokio::time::timeout(Duration::from_secs(2), accepted_rx)
        .await
        .expect("server should accept in-flight request")
        .expect("accepted signal");
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(state.draft_cancels.in_flight_count(), 1);

    cancel_draft_request_with_state(&state, "req-inflight".to_string()).unwrap();

    let err = tokio::time::timeout(Duration::from_secs(2), draft_task)
        .await
        .expect("cancelled draft must abort promptly")
        .expect("task join")
        .expect_err("cancelled draft must return Err");
    assert_eq!(err, "draft request cancelled");
    assert_eq!(state.draft_cancels.in_flight_count(), 0);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

