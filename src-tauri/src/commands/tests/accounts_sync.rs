use super::*;
use std::sync::Arc;

use chrono::Utc;
use hearth_core::*;
use hearth_mail_gmail::{
    token_secret_key, GmailConfig, LegacyOAuthClientKind, GmailProvider, OAuthTokens,
};
use tokio::net::TcpListener;

use crate::commands::accounts::sanitize_imap_connection_params;
use crate::commands::sync::ensure_imap_auth_allowed;
use crate::state::AppState;
use crate::storage;

#[tokio::test]
async fn imap_param_sanitization_circuit_breaker_switch_spam_and_removal_cleanup() {
    let dir = std::env::temp_dir().join(format!("hearth-imap-cmd-{}", uuid::Uuid::new_v4()));
    let preview_dir = dir.join("hearth-mail-previews");
    std::fs::create_dir_all(&preview_dir).unwrap();
    std::fs::write(preview_dir.join("imap-preview.pdf"), b"synthetic-bytes").unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    let sink = RecordingEventSink::default();

    // 1. Parameter sanitization strips spaces & applies preset defaults.
    let sanitized = sanitize_imap_connection_params(&ImapConnectionParams {
        preset: ImapPreset::Gmail,
        email: "  jordan@example.test ".to_string(),
        username: None,
        display_name: Some(" Jordan ".to_string()),
        app_password: "abcd efgh ijkl mnop".to_string(),
        imap_host: None,
        imap_port: None,
        imap_tls_mode: None,
        smtp_host: None,
        smtp_port: None,
        smtp_tls_mode: None,
    })
    .expect("gmail preset params sanitize");
    assert_eq!(sanitized.email, "jordan@example.test");
    assert_eq!(sanitized.app_password, "abcdefghijklmnop");
    assert_eq!(sanitized.imap_host.as_deref(), Some("imap.gmail.com"));
    assert_eq!(sanitized.imap_port, Some(993));
    assert_eq!(sanitized.imap_tls_mode, Some(ImapTlsMode::Tls));
    assert_eq!(sanitized.smtp_host.as_deref(), Some("smtp.gmail.com"));
    assert_eq!(sanitized.smtp_port, Some(465));
    assert_eq!(sanitized.smtp_tls_mode, Some(ImapTlsMode::Tls));

    // 2. AuthRequired is treated as definitive pre-accept send failure.
    assert!(is_definitive_pre_accept_send_error(
        &HearthError::AuthRequired {
            provider: "imap".to_string(),
            message: "SMTP AUTH failed".to_string(),
        }
    ));

    // 3. Switch existing Gmail OAuth account to IMAP preserves account.id and provider_thread_id.
    let now = Utc::now();
    let oauth_account = Account {
        id: "acc-gmail-keep".to_string(),
        provider: MailProviderKind::Gmail,
        email: "jordan@example.test".to_string(),
        display_name: Some("Jordan".to_string()),
        avatar_url: None,
        sync_cursor: Some("987654".to_string()),
        last_sync_at: Some(now),
        created_at: now,
        updated_at: now,
    };
    storage::upsert_account(&state.db, &oauth_account).unwrap();
    let existing_thread = FetchedThread {
        thread: Thread {
            id: "thr-keep-1".to_string(),
            account_id: oauth_account.id.clone(),
            provider_thread_id: "18f0a1b2c3d4e5f6".to_string(),
            subject: "Synthetic thread".to_string(),
            snippet: "Hello".to_string(),
            participants: vec![],
            category_id: Some(hearth_core::PRIMARY_CATEGORY_ID.to_string()),
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: true,
            needs_reply_source: Some("rule".to_string()),
            is_unread: false,
            is_starred: false,
            is_archived: false,
            is_trashed: false,
            snoozed_until: None,
            last_message_at: now,
            message_count: 1,
            label_ids: vec!["INBOX".to_string()],
            ai_confidence: Some(0.95),
            ai_provider_id: Some("local".to_string()),
            classification_source: Some("rule".to_string()),
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![],
        labels: vec![],
    };
    storage::upsert_fetched_threads(&state.db, &[existing_thread], &[]).unwrap();

    let imap_cfg = ImapAccountConfig {
        account_id: oauth_account.id.clone(),
        preset: ImapPreset::Gmail,
        imap_host: "imap.gmail.com".to_string(),
        imap_port: 993,
        imap_tls_mode: ImapTlsMode::Tls,
        smtp_host: "smtp.gmail.com".to_string(),
        smtp_port: 465,
        smtp_tls_mode: ImapTlsMode::Tls,
        username: oauth_account.email.clone(),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: vec![],
        updated_at: now,
    };
    let switched =
        storage::switch_account_provider_to_imap(&state.db, &oauth_account.id, &imap_cfg, now)
            .unwrap();
    assert_eq!(switched.id, oauth_account.id);
    assert_eq!(switched.provider, MailProviderKind::Imap);
    assert_eq!(switched.sync_cursor, None);
    let kept_threads = state
        .db
        .list_threads(Some(&oauth_account.id), None, 10)
        .unwrap();
    assert_eq!(kept_threads.len(), 1);
    assert_eq!(kept_threads[0].provider_thread_id, "18f0a1b2c3d4e5f6");

    // 4. IMAP SPAM-labeled thread lands in Spam view and clears when moved back to INBOX (AC 9).
    let spam_ft = FetchedThread {
        thread: Thread {
            id: "thr-imap-spam".to_string(),
            account_id: oauth_account.id.clone(),
            provider_thread_id: "18f0deadbeef0001".to_string(),
            subject: "Synthetic junk offer".to_string(),
            snippet: "Click here".to_string(),
            participants: vec![],
            category_id: None,
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: false,
            needs_reply_source: None,
            is_unread: true,
            is_starred: false,
            is_archived: true,
            is_trashed: false,
            snoozed_until: None,
            last_message_at: now,
            message_count: 1,
            label_ids: vec!["SPAM".to_string()],
            ai_confidence: None,
            ai_provider_id: Some("imap-spam".to_string()),
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![],
        labels: vec![],
    };
    storage::upsert_fetched_threads(&state.db, &[spam_ft], &[]).unwrap();
    let spam_view = list_threads_with_state(
        &state,
        ListThreadsRequest {
            account_id: Some(oauth_account.id.clone()),
            folder: Some("spam".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(spam_view.len(), 1);
    assert_eq!(spam_view[0].id, "thr-imap-spam");
    assert_eq!(
        spam_view[0].category_id.as_deref(),
        Some(hearth_core::SPAM_CATEGORY_ID)
    );
    let inbox_view = list_threads_with_state(
        &state,
        ListThreadsRequest {
            account_id: Some(oauth_account.id.clone()),
            folder: Some("inbox".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!inbox_view.iter().any(|t| t.id == "thr-imap-spam"));

    // 5. Auth circuit breaker marks reconnect_required immediately & skips background sync (AC 11).
    secrets
        .set_secret(&imap_password_secret_key(&oauth_account.id), "synthetic-pw")
        .unwrap();
    assert!(ensure_imap_auth_allowed(&state, &sink, &oauth_account.id).is_ok());
    assert!(!crate::sync_scheduler::should_skip_imap_background_sync(
        &state,
        &oauth_account.id
    ));

    handle_imap_auth_failure(&state, &sink, &oauth_account.id, "App password revoked");
    assert!(ensure_imap_auth_allowed(&state, &sink, &oauth_account.id).is_err());
    assert!(crate::sync_scheduler::should_skip_imap_background_sync(
        &state,
        &oauth_account.id
    ));
    {
        let auth_events = sink.account_auth_changed.lock().unwrap();
        assert_eq!(auth_events.len(), 1);
        assert!(auth_events[0].reconnect_required);
    }

    // 6. Account disconnect deletes IMAP password and OAuth tokens from Keychain, cascades DB rows, and clears previews.
    secrets
        .set_secret(&token_secret_key(&oauth_account.id), "synthetic-oauth")
        .unwrap();
    let disconnect = disconnect_account_with_sink(
        &state,
        &sink,
        oauth_account.id.clone(),
        &preview_dir,
    )
    .await
    .unwrap();
    assert_eq!(
        disconnect,
        DisconnectAccountResult {
            account_id: oauth_account.id.clone(),
            revoked: false,
            revoke_error: None,
        }
    );
    assert!(!secrets
        .has_secret(&imap_password_secret_key(&oauth_account.id))
        .unwrap());
    assert!(!secrets
        .has_secret(&token_secret_key(&oauth_account.id))
        .unwrap());
    assert!(state
        .db
        .get_imap_account_config(&oauth_account.id)
        .unwrap()
        .is_none());
    assert!(!preview_dir.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn disconnect_account_revokes_oauth_clears_keychain_db_and_previews() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen_body = Arc::new(std::sync::Mutex::new(String::new()));
    let seen_body_clone = Arc::clone(&seen_body);

    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let raw = read_full_http_request(&mut stream).await.unwrap_or_default();
        let body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        *seen_body_clone.lock().unwrap() = body;
        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
        write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
    });

    let dir =
        std::env::temp_dir().join(format!("hearth-disconnect-ok-{}", uuid::Uuid::new_v4()));
    let preview_dir = dir.join("hearth-mail-previews");
    std::fs::create_dir_all(&preview_dir).unwrap();
    std::fs::write(preview_dir.join("cached-attachment.pdf"), b"synthetic-bytes").unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            oauth_revoke_url: format!("http://{addr}/revoke"),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    seed_test_account_and_threads(&state);

    // Seed Keychain OAuth tokens, send_intents, and an account-scoped sender_rule.
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: Some("synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: None,
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();
    hearth_core::begin_send_intent(
        &state.db,
        hearth_core::NewSendIntent {
            idempotency_key: "idem-disconnect-1".to_string(),
            account_id: "acc-1".to_string(),
            thread_id: Some("thr-uncat-1".to_string()),
            to: vec![],
            cc: vec![],
            subject: "Synthetic subject".to_string(),
            body_hash: "hash-1".to_string(),
        },
    )
    .unwrap();
    state
        .db
        .upsert_sender_rule(&hearth_core::UpsertSenderRule {
            account_id: Some("acc-1".to_string()),
            sender_key: "sender@synthetic.example".to_string(),
            subject_pattern: None,
            category_id: "cat-receipts".to_string(),
            source: hearth_core::SenderRuleSource::Correction,
        })
        .unwrap();
    state
        .db
        .upsert_sender_rule(&hearth_core::UpsertSenderRule {
            account_id: None,
            sender_key: "global@synthetic.example".to_string(),
            subject_pattern: None,
            category_id: "cat-shipping".to_string(),
            source: hearth_core::SenderRuleSource::Correction,
        })
        .unwrap();

    let sink = RecordingEventSink::default();
    let result =
        disconnect_account_with_sink(&state, &sink, "acc-1".to_string(), &preview_dir)
            .await
            .expect("disconnect succeeds");
    server.await.unwrap();

    assert_eq!(
        result,
        DisconnectAccountResult {
            account_id: "acc-1".to_string(),
            revoked: true,
            revoke_error: None,
        }
    );
    assert_eq!(seen_body.lock().unwrap().as_str(), "token=synthetic-refresh");

    // Keychain item deleted.
    assert_eq!(secrets.get_secret(&token_secret_key("acc-1")).unwrap(), None);

    // Local SQLite data for acc-1 deleted (accounts, threads, send_intents, account sender_rules).
    assert!(state.db.list_accounts().unwrap().is_empty());
    assert!(state
        .db
        .query_threads(hearth_core::db::ThreadQuery {
            account_id: Some("acc-1"),
            limit: 50,
            ..Default::default()
        })
        .unwrap()
        .is_empty());
    assert!(hearth_core::get_send_intent(&state.db, "idem-disconnect-1")
        .unwrap()
        .is_none());
    // Account-scoped correction rule is deleted while global correction rule (account_id IS NULL) stays intact.
    let remaining_rules = state
        .db
        .list_sender_rules(None, Some(hearth_core::SenderRuleSource::Correction))
        .unwrap();
    assert_eq!(remaining_rules.len(), 1);
    assert_eq!(remaining_rules[0].account_id, None);
    assert_eq!(remaining_rules[0].sender_key, "global@synthetic.example");

    // Preview cache directory cleared.
    assert!(!preview_dir.exists());

    // Revoke HTTP call logged in What Left My Mac.
    let net_logs = state.db.list_network_log(10).unwrap();
    assert!(net_logs
        .iter()
        .any(|e| e.method == "POST" && e.path == "/revoke" && e.status_code == Some(200)));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn disconnect_account_completes_local_cleanup_when_revoke_fails() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let _ = read_full_http_request(&mut stream).await;
        let body = r#"{"error":"server_error","error_description":"revoke unavailable"}"#;
        let resp = format!(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
    });

    let dir =
        std::env::temp_dir().join(format!("hearth-disconnect-fail-{}", uuid::Uuid::new_v4()));
    let preview_dir = dir.join("hearth-mail-previews");
    std::fs::create_dir_all(&preview_dir).unwrap();
    std::fs::write(preview_dir.join("cached-image.png"), b"synthetic-img").unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            oauth_revoke_url: format!("http://{addr}/revoke"),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    seed_test_account_and_threads(&state);
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: Some("synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: None,
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let sink = RecordingEventSink::default();
    let result =
        disconnect_account_with_sink(&state, &sink, "acc-1".to_string(), &preview_dir)
            .await
            .expect("revoke failure must not block local cleanup");
    server.await.unwrap();

    assert_eq!(result.account_id, "acc-1");
    assert!(!result.revoked);
    assert!(result
        .revoke_error
        .as_deref()
        .is_some_and(|e| e.contains("revoke unavailable")));

    // Local cleanup STILL completed: Keychain deleted, DB rows deleted, previews cleared.
    assert_eq!(secrets.get_secret(&token_secret_key("acc-1")).unwrap(), None);
    assert!(state.db.list_accounts().unwrap().is_empty());
    assert!(!preview_dir.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn disconnect_hearth_oauth_account_revokes_and_clears_keychain_db_and_previews() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen_body = Arc::new(std::sync::Mutex::new(String::new()));
    let seen_body_clone = Arc::clone(&seen_body);

    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let raw = read_full_http_request(&mut stream).await.unwrap_or_default();
        let body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        *seen_body_clone.lock().unwrap() = body;
        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
        write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
    });

    let dir = std::env::temp_dir().join(format!(
        "hearth-disconnect-hearth-{}",
        uuid::Uuid::new_v4()
    ));
    let preview_dir = dir.join("hearth-mail-previews");
    std::fs::create_dir_all(&preview_dir).unwrap();
    std::fs::write(preview_dir.join("cached-hearth.pdf"), b"synthetic-bytes").unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            oauth_revoke_url: format!("http://{addr}/revoke"),
            hearth_oauth_client: Some(hearth_mail_gmail::GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                    .to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    seed_test_account_and_threads(&state);

    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-hearth-access".to_string(),
            refresh_token: Some("synthetic-hearth-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: None,
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let sink = RecordingEventSink::default();
    let result =
        disconnect_account_with_sink(&state, &sink, "acc-1".to_string(), &preview_dir)
            .await
            .expect("disconnect hearth account succeeds");
    server.await.unwrap();

    assert_eq!(
        result,
        DisconnectAccountResult {
            account_id: "acc-1".to_string(),
            revoked: true,
            revoke_error: None,
        }
    );
    assert_eq!(
        seen_body.lock().unwrap().as_str(),
        "token=synthetic-hearth-refresh"
    );
    assert_eq!(secrets.get_secret(&token_secret_key("acc-1")).unwrap(), None);
    assert!(state.db.list_accounts().unwrap().is_empty());
    assert!(!preview_dir.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sync_upsert_preserves_local_archive_while_op_is_pending() {
    let dir = std::env::temp_dir().join(format!(
        "hearth-pending-op-guard-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    seed_test_account_and_threads(&state);

    // Seed an INBOX label and attach it to thr-1 so we can verify label protection too.
    state
        .db
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES ('lbl-inbox', 'acc-1', 'INBOX', 'Inbox', 'system', '2026-12-15T00:00:00Z')",
                [],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-uncat-1', 'lbl-inbox')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

    let sink: Arc<dyn HearthEventSink> = Arc::new(RecordingEventSink::default());
    let op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-uncat-1".to_string(),
            message_id: None,
            kind: OpKind::Archive,
            payload_json: None,
        },
    )
    .unwrap();

    // Simulate an incoming sync batch from the server that STILL says thr-uncat-1 is in INBOX.
    let mut stale = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
    stale.thread.is_archived = false;
    stale.thread.is_unread = true;
    stale.thread.label_ids = vec!["INBOX".to_string()];

    storage::upsert_fetched_threads_with_new_messages(&state.db, &[stale.clone()], &[])
        .unwrap();

    let after_sync = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
    assert!(
        after_sync.thread.is_archived,
        "pending archive op must protect local is_archived from being overwritten by sync"
    );
    assert!(
        !after_sync.thread.label_ids.iter().any(|l| l == "INBOX"),
        "pending archive op must prevent sync from re-attaching INBOX label"
    );

    // Once the op succeeds, if repair has NOT completed yet, local is_archived=1 is STILL
    // protected so an interrupted repair never pulls archived threads back into Inbox.
    state
        .db
        .with_connection(|conn| {
            conn.execute(
                "UPDATE op_queue SET status = 'succeeded' WHERE id = ?1",
                rusqlite::params![op.id],
            )?;
            Ok(())
        })
        .unwrap();

    storage::upsert_fetched_threads_with_new_messages(&state.db, &[stale.clone()], &[])
        .unwrap();
    let still_protected = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
    assert!(
        still_protected.thread.is_archived,
        "while archive repair has not finished, server sync must never pull locally archived threads back to Inbox"
    );
    assert!(
        !still_protected.thread.label_ids.iter().any(|l| l == "INBOX"),
        "while archive repair has not finished, server sync must not re-attach INBOX"
    );

    // Once repair is marked complete and no op is pending, server state CAN update is_archived.
    state
        .db
        .set_metadata(
            &crate::repair::archive_repair_metadata_key("acc-1"),
            "1",
        )
        .unwrap();
    storage::upsert_fetched_threads_with_new_messages(&state.db, &[stale], &[]).unwrap();
    let after_settled = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
    assert!(
        !after_settled.thread.is_archived,
        "once op is settled and repair is done, server state can update is_archived"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn gmail_rate_limit_and_dead_token_emit_structured_sync_and_preflight_status() {

    // 1) Mock Gmail server returning 403 rateLimitExceeded ("Units per minute per user")
    let rl_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rl_addr = rl_listener.local_addr().unwrap();
    let rl_server = tokio::spawn(async move {
        for _ in 0..8 {
            let Ok((mut stream, _)) = rl_listener.accept().await else {
                break;
            };
            let _ = read_full_http_request(&mut stream).await;
            let body = r#"{"error":{"code":403,"message":"User-rate limit exceeded. Units per minute per user.","errors":[{"reason":"rateLimitExceeded"}]}}"#;
            let resp = format!(
                "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nRetry-After: 12\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!(
        "hearth-sync-rl-status-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{rl_addr}/gmail/v1"),
            oauth_token_url: format!("http://{rl_addr}/token"),
            rate_limit_max_retries: 0,
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    seed_test_account_and_threads(&state);
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: Some("synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let sink = Arc::new(RecordingEventSink::default());
    let sync_res = trigger_sync_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        "acc-1".to_string(),
    )
    .await;
    assert!(sync_res.is_err());

    let progress_events = sink.sync_progress.lock().unwrap().clone();
    let terminal = progress_events.last().expect("terminal sync progress event");
    assert_eq!(terminal.phase, "failed");
    assert!(terminal.done);
    assert_eq!(terminal.error_kind, Some(ProviderErrorKind::RateLimited));
    assert!(terminal.retry_at.is_some());

    // Preflight check immediately surfaces structured RateLimited (not "server didn't answer").
    let probe = check_account_connection_with_sink(&state, sink.as_ref(), "acc-1".to_string())
        .await
        .expect("preflight returns structured Ok result");
    assert_eq!(probe.error_kind, Some(ProviderErrorKind::RateLimited));
    assert!(!probe.reconnect_required);
    assert!(probe.retry_after_secs.is_some_and(|s| s >= 1));

    rl_server.abort();

    // 2) Dead refresh token (OAuth 400 invalid_grant) marks reconnect_required & pauses sync.
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    let dead_server = tokio::spawn(async move {
        for _ in 0..4 {
            let Ok((mut stream, _)) = dead_listener.accept().await else {
                break;
            };
            let _ = read_full_http_request(&mut stream).await;
            let body = r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#;
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    state.clear_account_rate_limit("acc-1");
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{dead_addr}/gmail/v1"),
            oauth_token_url: format!("http://{dead_addr}/token"),
            hearth_oauth_client: Some(hearth_mail_gmail::GmailOAuthClient {
                client_id: "000000000000-synthetic.apps.googleusercontent.com".to_string(),
                client_secret: Some("synthetic-client-secret".to_string()),
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    // Expire access token so GmailProvider attempts refresh and hits `invalid_grant`.
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-expired-access".to_string(),
            refresh_token: Some("synthetic-revoked-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(Utc::now() - chrono::Duration::minutes(10)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let dead_sink = Arc::new(RecordingEventSink::default());
    let dead_res = trigger_sync_with_sink(
        &state,
        Arc::clone(&dead_sink) as Arc<dyn HearthEventSink>,
        "acc-1".to_string(),
    )
    .await;
    assert!(dead_res.is_err());

    let dead_terminal = dead_sink
        .sync_progress
        .lock()
        .unwrap()
        .last()
        .cloned()
        .expect("terminal event");
    assert_eq!(
        dead_terminal.error_kind,
        Some(ProviderErrorKind::AuthDeadToken)
    );
    let auth_events = dead_sink.account_auth_changed.lock().unwrap().clone();
    assert!(auth_events
        .iter()
        .any(|e| e.account_id == "acc-1" && e.reconnect_required));
    assert_eq!(
        state.db.get_account_reconnect_state("acc-1").unwrap().map(|(r, _)| r),
        Some(true)
    );
    let acc = storage::get_account(&state.db, "acc-1").unwrap();
    assert!(crate::sync_scheduler::should_skip_background_sync(
        &state, &acc
    ));

    let dead_probe = check_account_connection_with_sink(
        &state,
        dead_sink.as_ref(),
        "acc-1".to_string(),
    )
    .await
    .expect("preflight returns structured Ok");
    assert_eq!(dead_probe.error_kind, Some(ProviderErrorKind::AuthDeadToken));
    assert!(dead_probe.reconnect_required);

    // In-place reconnect hint uses account email as login_hint and preserves local threads.
    let hint = resolve_gmail_oauth_reconnect_hint(&state, Some("acc-1")).unwrap();
    assert_eq!(hint.as_deref(), Some("user@example.com"));

    // Enqueue a local archive op while paused, then finalize reconnect -> op resumes & clears flag.
    let paused_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&dead_sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-uncat-1".to_string(),
            message_id: None,
            kind: OpKind::Archive,
            payload_json: None,
        },
    )
    .unwrap();
    // Push its available_at far into the future as if paused for auth.
    state
        .db
        .with_connection(|conn| {
            conn.execute(
                "UPDATE op_queue SET available_at = ?1 WHERE id = ?2",
                rusqlite::params![
                    (Utc::now() + chrono::Duration::days(30)).to_rfc3339(),
                    paused_op.id
                ],
            )?;
            Ok(())
        })
        .unwrap();

    finalize_gmail_reconnect_with_sink(
        &state,
        Arc::clone(&dead_sink) as Arc<dyn HearthEventSink>,
        &acc,
    );
    assert_eq!(
        state.db.get_account_reconnect_state("acc-1").unwrap().map(|(r, _)| r),
        Some(false)
    );
    let unresolved = list_unresolved_ops_with_state(&state, Some("acc-1".to_string())).unwrap();
    assert_eq!(unresolved.len(), 1);
    assert!(
        unresolved[0].available_at <= Utc::now() + chrono::Duration::seconds(2),
        "paused op must be made immediately runnable after reconnect"
    );

    dead_server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn one_time_archive_repair_is_one_way_resumable_after_rate_limit_and_idempotent() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let modified_threads = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let modified_clone = Arc::clone(&modified_threads);
    let list_calls = Arc::new(AtomicUsize::new(0));
    let list_calls_clone = Arc::clone(&list_calls);
    let fail_second_thread = Arc::new(AtomicBool::new(true));
    let fail_second_clone = Arc::clone(&fail_second_thread);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let Some(req) = read_full_http_request(&mut stream).await else {
                continue;
            };
            let first_line = req.lines().next().unwrap_or("");
            let mut parts = first_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let path = parts.next().unwrap_or("");

            let (status, body) = if method == "GET" && path.contains("/users/me/threads") {
                list_calls_clone.fetch_add(1, Ordering::SeqCst);
                // Server INBOX currently holds pt-archived-1, pt-archived-2, pt-inbox, pt-trashed, pt-unarchiving
                let already_done = modified_clone.lock().unwrap().clone();
                let all_inbox = [
                    "pt-archived-1",
                    "pt-archived-2",
                    "pt-inbox",
                    "pt-trashed",
                    "pt-unarchiving",
                ];
                let remaining: Vec<serde_json::Value> = all_inbox
                    .iter()
                    .filter(|id| !already_done.iter().any(|d| d == **id))
                    .map(|id| serde_json::json!({ "id": id }))
                    .collect();
                (
                    "200 OK",
                    serde_json::json!({ "threads": remaining }).to_string(),
                )
            } else if method == "POST" && path.ends_with("/modify") {
                let tid = path
                    .trim_end_matches("/modify")
                    .rsplit('/')
                    .next()
                    .unwrap_or("")
                    .to_string();
                if tid == "pt-archived-2" && fail_second_clone.load(Ordering::SeqCst) {
                    // Simulate a 403 rate limit on the 2nd archive repair thread during Run 1.
                    (
                        "403 Forbidden",
                        r#"{"error":{"code":403,"message":"Units per minute per user","errors":[{"reason":"rateLimitExceeded"}]}}"#.to_string(),
                    )
                } else {
                    assert!(
                        req.contains("\"removeLabelIds\":[\"INBOX\"]"),
                        "repair must only remove INBOX label, got: {req}"
                    );
                    modified_clone.lock().unwrap().push(tid.clone());
                    ("200 OK", serde_json::json!({ "id": tid }).to_string())
                }
            } else {
                ("404 Not Found", "{}".to_string())
            };

            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!(
        "hearth-archive-repair-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{addr}/gmail/v1"),
            rate_limit_max_retries: 0,
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    seed_test_account_and_threads(&state);
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let now = Utc::now();
    let mk_thread = |id: &str, ptid: &str, archived: bool, trashed: bool| FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_thread_id: ptid.to_string(),
            subject: format!("Subject {id}"),
            snippet: "snippet".to_string(),
            participants: vec![],
            label_ids: vec![],
            last_message_at: now,
            message_count: 1,
            is_unread: false,
            is_starred: false,
            is_archived: archived,
            is_trashed: trashed,
            category_id: Some("cat-primary".to_string()),
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: false,
            needs_reply_source: None,
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            snoozed_until: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![],
        labels: vec![],
    };
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[
            mk_thread("t-arch-1", "pt-archived-1", true, false),
            mk_thread("t-arch-2", "pt-archived-2", true, false),
            mk_thread("t-arch-already", "pt-archived-already-done", true, false),
            mk_thread("t-inbox", "pt-inbox", false, false),
            mk_thread("t-trashed", "pt-trashed", true, true),
            mk_thread("t-unarch", "pt-unarchiving", true, false),
        ],
        &[],
    )
    .unwrap();
    // Put a pending unarchive op on t-unarch so repair must skip it.
    state
        .db
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO op_queue (
                    id, account_id, thread_id, op_kind, status, attempts, max_attempts,
                    available_at, created_at, updated_at
                 ) VALUES ('op-unarch', 'acc-1', 't-unarch', 'unarchive', 'pending', 0, 5, ?1, ?1, ?1)",
                rusqlite::params![now.to_rfc3339()],
            )?;
            Ok(())
        })
        .unwrap();

    let account = storage::get_account(&state.db, "acc-1").unwrap();

    // Run 1: repairs pt-archived-1, hits 403 rate limit on pt-archived-2 -> returns Err(RateLimited)
    // and does NOT mark repair complete.
    let first = crate::repair::run_one_time_archive_repair_if_needed(&state, &account).await;
    assert!(
        matches!(first, Err(HearthError::RateLimited { .. })),
        "expected RateLimited on interrupted run 1, got: {first:?}"
    );
    assert_eq!(
        state
            .db
            .get_metadata(&crate::repair::archive_repair_metadata_key("acc-1"))
            .unwrap(),
        None
    );

    // Run 2: clear simulated rate limit -> resumes cleanly, archives remaining pt-archived-2, marks complete!
    fail_second_thread.store(false, Ordering::SeqCst);
    let second = crate::repair::run_one_time_archive_repair_if_needed(&state, &account)
        .await
        .expect("second repair run completes");
    assert_eq!(second, Some(1));
    assert_eq!(
        state
            .db
            .get_metadata(&crate::repair::archive_repair_metadata_key("acc-1"))
            .unwrap()
            .as_deref(),
        Some("1")
    );

    let mut modified = modified_threads.lock().unwrap().clone();
    modified.sort();
    assert_eq!(
        modified,
        vec!["pt-archived-1".to_string(), "pt-archived-2".to_string()],
        "repair must only archive locally archived non-trashed non-unarchiving threads still in server INBOX"
    );

    // Run 3: idempotent no-op, zero additional HTTP requests!
    let list_before = list_calls.load(Ordering::SeqCst);
    let third = crate::repair::run_one_time_archive_repair_if_needed(&state, &account)
        .await
        .expect("third run is a no-op");
    assert_eq!(third, None);
    assert_eq!(list_calls.load(Ordering::SeqCst), list_before);

    // Verify What Left My Mac logged REPAIR summary entries with repair_count.
    let logs = state.db.list_network_log(50).unwrap();
    let repair_logs: Vec<_> = logs.iter().filter(|e| e.method == "REPAIR").collect();
    assert!(
        !repair_logs.is_empty(),
        "expected REPAIR summary entry in network_log"
    );
    let total_logged: u32 = repair_logs
        .iter()
        .filter_map(|e| e.repair_count)
        .sum();
    assert_eq!(total_logged, 2);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn get_thread_hydrates_metadata_only_messages_on_demand() {

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let body_b64 = "SGVsbG8gZnJvbSBoeWRyYXRlZCBmdWxsIGJvZHk="; // "Hello from hydrated full body"
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let _ = read_full_http_request(&mut stream).await;
        let body = serde_json::json!({
            "id": "pt-meta-1",
            "messages": [{
                "id": "pm-meta-1",
                "threadId": "pt-meta-1",
                "labelIds": ["INBOX"],
                "snippet": "Hello from hydrated full body",
                "internalDate": "1734200000000",
                "payload": {
                    "mimeType": "text/plain",
                    "headers": [
                        { "name": "From", "value": "Sender <sender@synthetic.example>" },
                        { "name": "To", "value": "tester@synthetic.example" },
                        { "name": "Subject", "value": "Metadata only initially" }
                    ],
                    "body": { "data": body_b64 }
                }
            }]
        })
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
    });

    let dir = std::env::temp_dir().join(format!(
        "hearth-hydrate-thread-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{addr}/gmail/v1"),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    seed_test_account_and_threads(&state);
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let now = Utc::now();
    let meta_thread = FetchedThread {
        thread: Thread {
            id: "acc-1:pt-meta-1".to_string(),
            account_id: "acc-1".to_string(),
            provider_thread_id: "pt-meta-1".to_string(),
            subject: "Metadata only initially".to_string(),
            snippet: "Hello from hydrated full body".to_string(),
            participants: vec![],
            label_ids: vec!["INBOX".to_string()],
            last_message_at: now,
            message_count: 1,
            is_unread: true,
            is_starred: false,
            is_archived: false,
            is_trashed: false,
            category_id: None,
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: false,
            needs_reply_source: None,
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            snoozed_until: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: "acc-1:pm-meta-1".to_string(),
            thread_id: "acc-1:pt-meta-1".to_string(),
            account_id: "acc-1".to_string(),
            provider_message_id: "pm-meta-1".to_string(),
            from_addr: EmailAddress {
                name: Some("Sender".to_string()),
                email: "sender@synthetic.example".to_string(),
            },
            to_addrs: vec![EmailAddress {
                name: None,
                email: "tester@synthetic.example".to_string(),
            }],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: "Metadata only initially".to_string(),
            snippet: "Hello from hydrated full body".to_string(),
            body_text: None,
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
    storage::upsert_fetched_threads_with_new_messages(&state.db, &[meta_thread], &[]).unwrap();

    let hydrated = get_thread_with_state(&state, "acc-1:pt-meta-1".to_string())
        .await
        .expect("get_thread hydrates body on demand");
    assert_eq!(hydrated.messages.len(), 1);
    assert_eq!(
        hydrated.messages[0].body_text.as_deref(),
        Some("Hello from hydrated full body")
    );

    server.await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn trigger_sync_runs_archive_repair_before_sync_and_never_pulls_archived_back_to_inbox() {

    let request_log = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let request_log_clone = Arc::clone(&request_log);
    let in_server_inbox = Arc::new(std::sync::Mutex::new(true));
    let in_server_inbox_clone = Arc::clone(&in_server_inbox);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let Some(req) = read_full_http_request(&mut stream).await else {
                continue;
            };
            let first_line = req.lines().next().unwrap_or("");
            let mut parts = first_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let path = parts.next().unwrap_or("");
            request_log_clone
                .lock()
                .unwrap()
                .push(format!("{method} {path}"));

            let (status, content_type, body) = if method == "POST"
                && path.ends_with("/users/me/threads/pt-legacy-arch/modify")
            {
                *in_server_inbox_clone.lock().unwrap() = false;
                (
                    "200 OK",
                    "application/json",
                    r#"{"id":"pt-legacy-arch"}"#.to_string(),
                )
            } else if method == "GET" && path.contains("/users/me/threads") && !path.contains("/pt-") {
                let still_in_inbox = *in_server_inbox_clone.lock().unwrap();
                let threads = if still_in_inbox {
                    serde_json::json!([{ "id": "pt-legacy-arch" }])
                } else {
                    serde_json::json!([])
                };
                (
                    "200 OK",
                    "application/json",
                    serde_json::json!({ "threads": threads }).to_string(),
                )
            } else if method == "GET" && path.contains("/users/me/profile") {
                (
                    "200 OK",
                    "application/json",
                    r#"{"emailAddress":"user@example.com","historyId":"500"}"#.to_string(),
                )
            } else if method == "GET" && path.contains("/users/me/labels") {
                (
                    "200 OK",
                    "application/json",
                    r#"{"labels":[{"id":"INBOX","name":"INBOX","type":"system"}]}"#.to_string(),
                )
            } else if method == "POST" && path.contains("/batch/gmail/v1") {
                ("404 Not Found", "application/json", "{}".to_string())
            } else {
                ("200 OK", "application/json", "{}".to_string())
            };

            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!(
        "hearth-sync-repair-order-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
    state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: format!("http://{addr}/gmail/v1"),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
            state.db.clone(),
        )),
    ));
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "user@example.com".to_string(),
            display_name: Some("User".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-1",
        &OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(now + chrono::Duration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    // Seed a locally archived thread (no pending op) that is still in server INBOX.
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: Thread {
                id: "acc-1:pt-legacy-arch".to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: "pt-legacy-arch".to_string(),
                subject: "Locally archived before upgrade".to_string(),
                snippet: "snippet".to_string(),
                participants: vec![],
                label_ids: vec![],
                last_message_at: now,
                message_count: 1,
                is_unread: false,
                is_starred: false,
                is_archived: true,
                is_trashed: false,
                category_id: Some("cat-primary".to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                snoozed_until: None,
                decision_signals: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();

    let sink = Arc::new(RecordingEventSink::default());
    trigger_sync_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        "acc-1".to_string(),
    )
    .await
    .expect("trigger_sync succeeds");

    // Verify repair archived the thread on the server BEFORE sync_progressive fetched profile/labels!
    assert!(!*in_server_inbox.lock().unwrap());
    let log = request_log.lock().unwrap().clone();
    let modify_idx = log
        .iter()
        .position(|entry| entry.starts_with("POST ") && entry.ends_with("/pt-legacy-arch/modify"))
        .expect("repair modify request was issued");
    let profile_idx = log
        .iter()
        .position(|entry| entry.contains("/users/me/profile"))
        .expect("sync profile request was issued");
    assert!(
        modify_idx < profile_idx,
        "one-time archive repair must run before sync_progressive; log was: {log:?}"
    );

    // Local thread remains archived and terminal SyncProgressEvent reports repair_count = Some(1).
    let local = storage::get_fetched_thread(&state.db, "acc-1:pt-legacy-arch").unwrap();
    assert!(local.thread.is_archived);
    let terminal = sink
        .sync_progress
        .lock()
        .unwrap()
        .iter()
        .find(|e| e.done && e.phase == "complete")
        .cloned()
        .expect("complete sync progress event");
    assert_eq!(terminal.repair_count, Some(1));

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn list_accounts_populates_reconnect_required_for_gmail_and_imap_across_restart() {
    let dir = std::env::temp_dir().join(format!(
        "hearth-list-accounts-reconnect-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    let now = Utc::now();

    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-gmail-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "gmail@synthetic.example".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-imap-1".to_string(),
            provider: MailProviderKind::Imap,
            email: "imap@synthetic.example".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();
    state
        .db
        .upsert_imap_account_config(&ImapAccountConfig {
            account_id: "acc-imap-1".to_string(),
            preset: ImapPreset::Gmail,
            imap_host: "imap.gmail.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.gmail.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: ImapTlsMode::Tls,
            username: "imap@synthetic.example".to_string(),
            reconnect_required: false,
            reconnect_reason: None,
            failed_auth_timestamps: vec![],
            updated_at: now,
        })
        .unwrap();

    state
        .db
        .mark_account_reconnect_required("acc-gmail-1", "invalid_grant", now)
        .unwrap();
    state
        .db
        .mark_imap_auth_failure("acc-imap-1", "App password revoked", now)
        .unwrap();

    let views = list_accounts_with_state(&state).unwrap();
    let gmail = views.iter().find(|v| v.account.id == "acc-gmail-1").unwrap();
    assert!(gmail.reconnect_required);
    assert_eq!(gmail.reconnect_reason.as_deref(), Some("invalid_grant"));

    // Verify JSON serialization flattens `Account` fields alongside `reconnect_required`.
    let gmail_json = serde_json::to_value(gmail).unwrap();
    assert_eq!(gmail_json["id"], "acc-gmail-1");
    assert_eq!(gmail_json["reconnect_required"], true);
    assert_eq!(gmail_json["reconnect_reason"], "invalid_grant");

    let imap = views.iter().find(|v| v.account.id == "acc-imap-1").unwrap();
    assert!(imap.reconnect_required);
    assert_eq!(
        imap.reconnect_reason.as_deref(),
        Some("App password revoked")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn normal_pending_undo_emits_undone_with_reverted_false() {
    let dir = std::env::temp_dir().join(format!(
        "hearth-pending-undo-reverted-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    seed_test_account_and_threads(&state);

    let sink = Arc::new(RecordingEventSink::default());
    let op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-uncat-1".to_string(),
            message_id: None,
            kind: OpKind::Archive,
            payload_json: None,
        },
    )
    .unwrap();

    undo_op_with_sink(&state, Arc::clone(&sink) as Arc<dyn HearthEventSink>, op.id)
        .unwrap();
    let events = sink.op_status.lock().unwrap().clone();
    let undo_ev = events
        .iter()
        .find(|e| e.status == hearth_core::OpStatus::Undone)
        .expect("undone op_status event");
    assert!(
        !undo_ev.reverted,
        "user-initiated pending undo must emit reverted=false so UI does not show failure banner"
    );
    assert_eq!(undo_ev.error, None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn spaces_commands_roundtrip_and_scope_threads() {
    let dir = std::env::temp_dir().join(format!("hearth-spaces-cmd-{}", uuid::Uuid::new_v4()));
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    let now = Utc::now();

    for (id, email) in [
        ("acc-a", "personal@example.com"),
        ("acc-b", "work@example.com"),
    ] {
        crate::storage::upsert_account(
            &state.db,
            &Account {
                id: id.to_string(),
                provider: MailProviderKind::Gmail,
                email: email.to_string(),
                display_name: Some(id.to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
    }
    state
        .db
        .with_connection(|conn| {
            let ts = now.to_rfc3339();
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-a', 'acc-a', 'thr-a', 'Personal Note', 'hi', '[]', 'cat-primary', 1, 0, 0, 0, ?1, 1, ?1, ?1)",
                rusqlite::params![ts],
            )?;
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-b', 'acc-b', 'thr-b', 'Work Roadmap', 'plan', '[]', 'cat-primary', 1, 0, 0, 0, ?1, 1, ?1, ?1)",
                rusqlite::params![ts],
            )?;
            Ok(())
        })
        .unwrap();

    let created = create_space_with_state(
        &state,
        hearth_core::CreateSpaceRequest {
            name: "Work".to_string(),
            color_preset: hearth_core::SpaceColorPreset::Cobalt,
            account_ids: vec!["acc-b".to_string()],
        },
    )
    .unwrap();
    assert_eq!(created.name, "Work");
    assert_eq!(created.account_ids, vec!["acc-b"]);

    let views = list_accounts_with_state(&state).unwrap();
    assert_eq!(
        views
            .iter()
            .find(|v| v.account.id == "acc-b")
            .unwrap()
            .space_id
            .as_deref(),
        Some(created.id.as_str())
    );
    assert_eq!(
        views
            .iter()
            .find(|v| v.account.id == "acc-a")
            .unwrap()
            .space_id,
        None
    );

    let scoped = list_threads_with_state(
        &state,
        ListThreadsRequest {
            space_id: Some(created.id.clone()),
            limit: Some(50),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(scoped.len(), 1);
    assert_eq!(scoped[0].id, "thr-b");

    set_active_space_with_state(&state, Some(created.id.clone())).unwrap();
    assert_eq!(
        get_active_space_with_state(&state).unwrap().as_deref(),
        Some(created.id.as_str())
    );

    delete_space_with_state(&state, created.id).unwrap();
    assert_eq!(get_active_space_with_state(&state).unwrap(), None);
    assert!(list_spaces_with_state(&state).unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn thread_message_count_stays_in_sync_across_full_prune_imap_incremental_and_sent_dedup() {
    let dir = std::env::temp_dir().join(format!("hearth-cmd-msg-count-sync-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
    let now = Utc::now();

    let gmail_acc = Account {
        id: "acc-mc-gmail".to_string(),
        provider: MailProviderKind::Gmail,
        email: "mc-gmail@example.com".to_string(),
        display_name: None,
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: Some(now),
        created_at: now,
        updated_at: now,
    };
    let imap_acc = Account {
        id: "acc-mc-imap".to_string(),
        provider: MailProviderKind::Imap,
        email: "mc-imap@example.com".to_string(),
        display_name: None,
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: Some(now),
        created_at: now,
        updated_at: now,
    };
    storage::upsert_account(&state.db, &gmail_acc).unwrap();
    storage::upsert_account(&state.db, &imap_acc).unwrap();

    let make_msg = |account_id: &str,
                    thread_id: &str,
                    pmid: &str,
                    rfc_id: &str,
                    sent_offset_mins: i64,
                    labels: Vec<&str>| {
        let ts = now - chrono::Duration::minutes(sent_offset_mins);
        Message {
            id: format!("{account_id}:{pmid}"),
            thread_id: thread_id.to_string(),
            account_id: account_id.to_string(),
            provider_message_id: pmid.to_string(),
            from_addr: EmailAddress {
                name: Some("Alex".to_string()),
                email: "alex@example.com".to_string(),
            },
            to_addrs: vec![EmailAddress {
                name: None,
                email: "sam@example.com".to_string(),
            }],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: "Grouped Thread".to_string(),
            snippet: format!("Snippet {pmid}"),
            body_text: Some(format!("Body {pmid}")),
            body_html: None,
            sent_at: ts,
            is_unread: false,
            is_draft: labels.contains(&"DRAFT"),
            has_attachments: false,
            headers_json: Some(serde_json::json!({ "Message-ID": rfc_id })),
            label_ids: labels.into_iter().map(str::to_string).collect(),
            created_at: ts,
        }
    };

    let make_thread = |account_id: &str, p_tid: &str, msgs: Vec<Message>, count: u32| {
        let tid = format!("{account_id}:{p_tid}");
        let last_at = msgs.iter().map(|m| m.sent_at).max().unwrap_or(now);
        FetchedThread {
            thread: Thread {
                id: tid,
                account_id: account_id.to_string(),
                provider_thread_id: p_tid.to_string(),
                subject: "Grouped Thread".to_string(),
                snippet: "Latest".to_string(),
                participants: vec![EmailAddress {
                    name: Some("Alex".to_string()),
                    email: "alex@example.com".to_string(),
                }],
                category_id: None,
                classification_source: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: last_at,
                message_count: count,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                decision_signals: None,
                created_at: last_at,
                updated_at: last_at,
            },
            messages: msgs,
            labels: vec![],
        }
    };

    // 1. Gmail full-thread sync: 2 real messages + 1 draft, then draft removed -> prunes stale draft so both list and reader show 2.
    let g_tid = "acc-mc-gmail:g-thr-1";
    let g_initial = make_thread(
        "acc-mc-gmail",
        "g-thr-1",
        vec![
            make_msg("acc-mc-gmail", g_tid, "gm-1", "<g1@example.com>", 30, vec!["INBOX"]),
            make_msg("acc-mc-gmail", g_tid, "gm-2", "<g2@example.com>", 20, vec!["INBOX"]),
            make_msg("acc-mc-gmail", g_tid, "gm-draft-old", "<gd@example.com>", 10, vec!["DRAFT"]),
        ],
        3,
    );
    storage::upsert_fetched_threads(&state.db, &[g_initial], &[]).unwrap();

    let g_after_discard = make_thread(
        "acc-mc-gmail",
        "g-thr-1",
        vec![
            make_msg("acc-mc-gmail", g_tid, "gm-1", "<g1@example.com>", 30, vec!["INBOX"]),
            make_msg("acc-mc-gmail", g_tid, "gm-2", "<g2@example.com>", 20, vec!["INBOX"]),
        ],
        2,
    );
    storage::upsert_fetched_threads(&state.db, &[g_after_discard], &[]).unwrap();

    let g_fetched = storage::get_fetched_thread(&state.db, g_tid).unwrap();
    assert_eq!(g_fetched.messages.len(), 2);
    assert_eq!(g_fetched.thread.message_count, 2);
    let g_listed = list_threads_with_state(
        &state,
        ListThreadsRequest {
            account_id: Some("acc-mc-gmail".to_string()),
            limit: Some(50),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(g_listed[0].message_count, 2);

    // 2. IMAP incremental sync (prune_missing_messages = false): 2 existing messages + 1 new incremental message
    //    must preserve existing messages and reconcile count to 3 (not clobber to 1).
    let i_tid = "acc-mc-imap:i-thr-1";
    let i_initial = make_thread(
        "acc-mc-imap",
        "i-thr-1",
        vec![
            make_msg("acc-mc-imap", i_tid, "imap-in-1", "<i1@example.com>", 30, vec!["INBOX"]),
            make_msg("acc-mc-imap", i_tid, "imap-in-2", "<i2@example.com>", 20, vec!["INBOX"]),
        ],
        2,
    );
    storage::upsert_fetched_threads_with_new_messages_opts(&state.db, &[i_initial], &[], false)
        .unwrap();

    let i_delta = make_thread(
        "acc-mc-imap",
        "i-thr-1",
        vec![make_msg(
            "acc-mc-imap",
            i_tid,
            "imap-in-3",
            "<i3@example.com>",
            5,
            vec!["INBOX"],
        )],
        1,
    );
    storage::upsert_fetched_threads_with_new_messages_opts(&state.db, &[i_delta], &[], false)
        .unwrap();

    let i_fetched = storage::get_fetched_thread(&state.db, i_tid).unwrap();
    assert_eq!(i_fetched.messages.len(), 3);
    assert_eq!(i_fetched.thread.message_count, 3);
    let i_listed = list_threads_with_state(
        &state,
        ListThreadsRequest {
            account_id: Some("acc-mc-imap".to_string()),
            limit: Some(50),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(i_listed[0].message_count, 3);

    // 3. IMAP Sent backfill with folder-scoped duplicate provider_message_id sharing the same Message-ID
    //    must NOT double-count (stays 3, not 5).
    let i_sent_dups = make_thread(
        "acc-mc-imap",
        "i-thr-1",
        vec![
            make_msg("acc-mc-imap", i_tid, "imap-sent-1", "<i1@example.com>", 30, vec!["SENT"]),
            make_msg("acc-mc-imap", i_tid, "imap-sent-2", "<i2@example.com>", 20, vec!["SENT"]),
        ],
        2,
    );
    storage::upsert_sent_backfill_threads(&state.db, "acc-mc-imap", &[i_sent_dups], true).unwrap();

    let i_after_backfill = storage::get_fetched_thread(&state.db, i_tid).unwrap();
    assert_eq!(i_after_backfill.messages.len(), 3);
    assert_eq!(i_after_backfill.thread.message_count, 3);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn silent_transient_sync_retry_escalates_after_one_hour_and_clears_on_recovery() {
    let dir = std::env::temp_dir().join(format!(
        "hearth-silent-retry-e2e-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets: Arc<dyn hearth_core::SecretStore> = Arc::new(InMemorySecretStore::new());
    let now = Utc::now();

    // Mock Gmail server that returns HTTP 503 while `fail_mode` is true, then HTTP 200 on recovery.
    let fail_mode = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_fail = Arc::clone(&fail_mode);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let fail = server_fail.load(std::sync::atomic::Ordering::SeqCst);
            let _ = read_full_http_request(&mut stream).await;
            let resp = if fail {
                let body = r#"{"error":{"code":503,"message":"Backend Error"}}"#;
                format!(
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
            } else {
                let body = r#"{"historyId":"9001"}"#;
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
            };
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let gmail_cfg = hearth_mail_gmail::GmailConfig {
        api_base_url: format!("http://{addr}"),
        ..Default::default()
    };
    let mut state = AppState::in_memory_for_test(Arc::clone(&secrets), dir.join("config.toml"));
    let gmail_provider = Arc::new(hearth_mail_gmail::GmailProvider::from_database(
        gmail_cfg,
        Arc::clone(&secrets),
        state.db.clone(),
    ));
    state = state.with_gmail_provider(gmail_provider);

    let acc = Account {
        id: "acc-silent-1".to_string(),
        provider: MailProviderKind::Gmail,
        email: "acct1@synthetic.example".to_string(),
        display_name: None,
        avatar_url: None,
        sync_cursor: Some("9000".to_string()),
        last_sync_at: Some(now),
        created_at: now,
        updated_at: now,
    };
    storage::upsert_account(&state.db, &acc).unwrap();
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        &acc.id,
        &hearth_mail_gmail::OAuthTokens {
            access_token: "synthetic-token".to_string(),
            refresh_token: Some("synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(hearth_mail_gmail::GMAIL_MODIFY_SCOPE.to_string()),
            expires_at: Some(now + chrono::Duration::hours(1)),
            client_kind: hearth_mail_gmail::LegacyOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    let sink = Arc::new(RecordingEventSink::default());

    // 1. First transient 503 -> retries silently, needs_user_action == false.
    let res1 = trigger_sync_with_sink(&state, Arc::clone(&sink) as Arc<dyn HearthEventSink>, acc.id.clone()).await;
    assert!(res1.is_err());

    let progress1 = sink
        .sync_progress
        .lock()
        .unwrap()
        .last()
        .cloned()
        .expect("terminal sync progress");
    assert_eq!(progress1.phase, "failed");
    assert_eq!(
        progress1.error_kind,
        Some(hearth_core::ProviderErrorKind::ServiceUnavailable)
    );
    assert!(progress1.retrying_silently);
    assert!(!progress1.needs_user_action);
    assert_eq!(progress1.action_reason, None);
    assert!(progress1.retry_at.is_some());
    assert!(progress1.retry_after_secs.is_some_and(|s| (1..=300).contains(&s)));
    assert_eq!(progress1.consecutive_failures, Some(1));

    let statuses1 = get_sync_status_with_state(&state, Utc::now()).unwrap();
    assert_eq!(statuses1.len(), 1);
    assert_eq!(statuses1[0].state, crate::events::AccountSyncHealthState::Retrying);
    assert!(!statuses1[0].needs_user_action);

    // 2. Simulate > 1 hour of uninterrupted transient failures -> escalates to RetryExhausted.
    let future_over_1h = Utc::now() + chrono::Duration::seconds(3_605);
    let statuses_over_1h = get_sync_status_with_state(&state, future_over_1h).unwrap();
    assert_eq!(
        statuses_over_1h[0].state,
        crate::events::AccountSyncHealthState::NeedsAction
    );
    assert!(statuses_over_1h[0].needs_user_action);
    assert_eq!(
        statuses_over_1h[0].action_reason,
        Some(crate::events::SyncActionReason::RetryExhausted)
    );

    let conn_health =
        crate::connections_health::build_connections_health(&state, future_over_1h).unwrap();
    assert!(conn_health.accounts[0].needs_user_action);
    assert!(conn_health.accounts[0].needs_attention);
    assert_eq!(
        conn_health.accounts[0].action_reason,
        Some(crate::events::SyncActionReason::RetryExhausted)
    );

    // 3. Validate notify_sync_trigger accepts expected reasons and rejects invalid ones.
    for valid in ["online", "focus", "visible", "token_refreshed"] {
        assert!(notify_sync_trigger_with_state(&state, valid).is_ok());
    }
    assert!(notify_sync_trigger_with_state(&state, "bogus").is_err());

    // 4. Heal server + reset HTTP client pool -> sync succeeds and clears needs_user_action.
    fail_mode.store(false, std::sync::atomic::Ordering::SeqCst);
    state.gmail_provider.reset_http_clients();
    let res_ok = trigger_sync_with_sink(&state, Arc::clone(&sink) as Arc<dyn HearthEventSink>, acc.id.clone()).await;
    assert!(res_ok.is_ok());

    let statuses_ok = get_sync_status_with_state(&state, Utc::now()).unwrap();
    assert_eq!(statuses_ok[0].state, crate::events::AccountSyncHealthState::Idle);
    assert!(!statuses_ok[0].needs_user_action);
    assert_eq!(statuses_ok[0].action_reason, None);
    assert_eq!(statuses_ok[0].consecutive_failures, 0);

    let health_events = sink.sync_health_changed.lock().unwrap().clone();
    assert!(health_events
        .last()
        .is_some_and(|e| e.state == crate::events::AccountSyncHealthState::Idle && !e.needs_user_action));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn storage_upsert_protects_local_state_when_op_queue_has_failed_or_pending_op() {
    let dir = std::env::temp_dir().join(format!(
        "hearth-storage-op-protect-{}",
        uuid::Uuid::new_v4()
    ));
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    seed_test_account_and_threads(&state);
    let now = Utc::now();
    let now_s = now.to_rfc3339();

    // Locally mark thread read & archived, with a legacy `failed` op still in op_queue.
    state
        .db
        .with_connection(|c| {
            c.execute(
                "UPDATE threads SET is_unread = 0, is_archived = 1 WHERE id = 'thr-uncat-1'",
                [],
            )?;
            c.execute(
                "INSERT INTO op_queue (id, account_id, thread_id, op_kind, status, attempts, max_attempts, available_at, created_at, updated_at)
                 VALUES ('op-failed-protect', 'acc-1', 'thr-uncat-1', 'archive', 'failed', 5, 5, ?1, ?1, ?1)",
                rusqlite::params![now_s],
            )?;
            Ok(())
        })
        .unwrap();

    // Incoming server sync claims the thread is still unread & in INBOX.
    let server_snapshot = FetchedThread {
        thread: Thread {
            id: "thr-uncat-1".to_string(),
            account_id: "acc-1".to_string(),
            provider_thread_id: "p-thr-uncat-1".to_string(),
            subject: "Subject thr-uncat-1".to_string(),
            snippet: "Snippet".to_string(),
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
            label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![],
        labels: vec![],
    };

    storage::upsert_fetched_threads(&state.db, &[server_snapshot], &[]).unwrap();

    let after = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
    assert!(
        !after.thread.is_unread && after.thread.is_archived,
        "incoming sync must NEVER overwrite local state while unresolved (even failed) op exists"
    );

    let _ = std::fs::remove_dir_all(&dir);
}


