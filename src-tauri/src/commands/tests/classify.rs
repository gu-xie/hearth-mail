use super::*;
use std::sync::Arc;

use chrono::Utc;
use hearth_core::*;
use hearth_ops::OpEventSink;
use tokio::net::TcpListener;

use crate::fake_provider::DEMO_WORK_ACCOUNT_ID;
use crate::state::AppState;
use crate::storage;

#[test]
fn list_threads_for_classification_filters_and_strips_html_with_utf8_cap() {
    let dir = std::env::temp_dir().join(format!("hearth-list-cls-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_for_test(
        Arc::new(InMemorySecretStore::new()),
        dir.join("config.toml"),
    );
    seed_test_account_and_threads(&state);

    let candidates =
        storage::list_threads_for_classification(&state.db, Some("acc-1"), true, false, 10)
            .unwrap();
    let ids: Vec<&str> = candidates.iter().map(|c| c.thread_id.as_str()).collect();
    assert_eq!(ids, vec!["thr-uncat-1", "thr-uncat-html"]);
    assert_eq!(candidates[0].body_excerpt.chars().count(), 1200);
    assert_eq!(candidates[1].body_excerpt, "Invoice #99 total $42");

    // Mark thr-uncat-html as evaluated-but-left-in-other (`category_id = NULL`, `ai_provider_id = "local"`).
    storage::update_thread_classification(&state.db, "thr-uncat-html", None, 0.2, "local")
        .unwrap();

    let unevaluated =
        storage::list_threads_for_classification(&state.db, None, true, false, 10).unwrap();
    assert_eq!(
        unevaluated
            .iter()
            .map(|c| c.thread_id.as_str())
            .collect::<Vec<_>>(),
        vec!["thr-uncat-1"]
    );

    let uncategorized =
        storage::list_threads_for_classification(&state.db, None, false, false, 10).unwrap();
    assert_eq!(
        uncategorized
            .iter()
            .map(|c| c.thread_id.as_str())
            .collect::<Vec<_>>(),
        vec!["thr-uncat-1"],
        "evaluated Other threads (ai_provider_id IS NOT NULL) must be skipped when reclassify_all=false"
    );

    let all =
        storage::list_threads_for_classification(&state.db, None, false, true, 10).unwrap();
    assert_eq!(
        all.iter().map(|c| c.thread_id.as_str()).collect::<Vec<_>>(),
        vec!["thr-uncat-1", "thr-uncat-html", "thr-cat-1"]
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn classify_backlog_with_sink_classifies_skips_categorized_and_reclassifies_all() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        let mut call_idx = 0usize;
        while let Ok((mut stream, _)) = listener.accept().await {
            let _ = read_full_http_request(&mut stream).await;
            let label = if call_idx == 1 { "other" } else { "updates" };
            let confidence = if call_idx == 1 { 0.35 } else { 0.92 };
            call_idx += 1;
            let body = serde_json::json!({
                "request_id": format!("req-{call_idx}"),
                "provider_id": "mock-jev",
                "model": "clef-flash",
                "label": label,
                "confidence": confidence,
                "scores": [{ "label": label, "probability": confidence }],
                "raw_score": null,
                "latency_ms": 9,
                "leaves_device": false
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-backlog-ok-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    seed_test_account_and_threads(&state);
    let sink = RecordingEventSink::default();

    // 1. Classify uncategorized threads only (skips `thr-cat-1`, `thr-archived`, `thr-trashed`).
    let first = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await
    .expect("backlog classify succeeds");

    assert_eq!(first.active_profile, "local");
    assert_eq!(first.total_candidates, 2);
    assert_eq!(first.classified, 2);
    assert_eq!(first.categorized, 2);
    assert_eq!(first.left_in_other, 0);
    assert_eq!(first.failed, 0);
    assert_eq!(first.last_error, None);

    // Verify thr-uncat-1 became cat-updates (sub_category_id resolved), low-confidence thr-uncat-html
    // fell back to cat-primary (or rule/fallback), and thr-cat-1 stayed cat-needs-reply.
    let threads = state.db.list_threads(Some("acc-1"), None, 20).unwrap();
    let cat_of = |id: &str| {
        threads
            .iter()
            .find(|t| t.id == id)
            .and_then(|t| t.category_id.clone())
    };
    assert_eq!(cat_of("thr-uncat-1").as_deref(), Some("cat-updates"));
    assert_eq!(cat_of("thr-uncat-html").as_deref(), Some("cat-updates"));
    assert_eq!(cat_of("thr-cat-1").as_deref(), Some("cat-needs-reply"));

    // Verify events and NetworkLogPurpose::Classify entries.
    {
        let progress = sink.sync_progress.lock().unwrap();
        assert_eq!(progress.first().unwrap().phase, "classifying");
        assert!(!progress.first().unwrap().done);
        assert!(progress.last().unwrap().done);

        let updated = sink.thread_updated.lock().unwrap();
        assert_eq!(updated.len(), 2);
        assert!(updated.iter().all(|e| e.reason == "classified"));

        let logged = sink.network_logged.lock().unwrap();
        assert!(!logged.is_empty());
        assert!(logged
            .iter()
            .all(|e| e.entry.purpose == hearth_core::NetworkLogPurpose::Classify));

        let health = sink.provider_health.lock().unwrap();
        assert_eq!(health.len(), 1);
        assert_eq!(health[0].health.status, HealthStatus::Healthy);
    }

    // 2. With `only_unevaluated: true` (post-sync auto pass), `thr-uncat-html` is skipped because ai_provider_id is set.
    let post_sync = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: None,
        },
        true,
    )
    .await
    .expect("post-sync pass succeeds");
    assert_eq!(post_sync.total_candidates, 0);

    // 3. With `reclassify_all: true`, all 3 inbox threads are re-classified (including `thr-cat-1`).
    let reclass = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(true),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await
    .expect("reclassify_all succeeds");
    assert_eq!(reclass.total_candidates, 3);
    assert_eq!(reclass.classified, 3);
    assert_eq!(reclass.categorized, 3);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn classify_backlog_with_sink_fails_fast_on_http_401_and_respects_off_profile() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let request_count_srv = Arc::clone(&request_count);

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            request_count_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let _ = read_full_http_request(&mut stream).await;
            let body = r#"{"error":"invalid api key"}"#;
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-backlog-401-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    seed_test_account_and_threads(&state);
    // Add a 3rd uncategorized thread so we verify fail-fast stops after 2 requests.
    let now = Utc::now();
    storage::upsert_fetched_threads(
        &state.db,
        &[FetchedThread {
            thread: Thread {
                id: "thr-uncat-3".to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: "p-thr-uncat-3".to_string(),
                subject: "Third thread".to_string(),
                snippet: "Body 3".to_string(),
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
                label_ids: vec![],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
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

    let sink = RecordingEventSink::default();
    let result = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await
    .expect("returns summary with failure info");

    assert_eq!(result.total_candidates, 3);
    assert_eq!(result.classified, 0);
    assert_eq!(result.failed, 2);
    assert!(result
        .last_error
        .as_deref()
        .is_some_and(|e| e.contains("401")));
    assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

    let logs = state.db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    assert!(logs
        .iter()
        .all(|l| l.purpose == hearth_core::NetworkLogPurpose::Classify && l.status_code == Some(401)));

    {
        let health = sink.provider_health.lock().unwrap();
        assert_eq!(health.len(), 1);
        assert_eq!(health[0].health.status, HealthStatus::Unavailable);
    }

    // Verify 'off' profile behavior: deterministic rules + notifications fallback with ZERO network calls.
    let logs_before_off = state.db.list_network_log(20).unwrap().len();
    let explicit_off = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            profile_id: Some("off".to_string()),
            ..Default::default()
        },
        false,
    )
    .await
    .expect("off profile classifies locally with deterministic rules and notifications fallback");
    assert_eq!(explicit_off.active_profile, "off");
    assert_eq!(explicit_off.total_candidates, 3);
    assert_eq!(explicit_off.classified, 3);
    assert_eq!(explicit_off.categorized, 3);
    assert_eq!(explicit_off.failed, 0);
    assert_eq!(state.db.list_network_log(20).unwrap().len(), logs_before_off);
    let t3 = storage::get_fetched_thread(&state.db, "thr-uncat-3").unwrap();
    assert_eq!(t3.thread.category_id.as_deref(), Some("cat-primary"));
    assert_eq!(
        t3.thread.classification_source.as_deref(),
        Some(hearth_core::CLASSIFICATION_SOURCE_FALLBACK)
    );

    let auto_off = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            profile_id: Some("off".to_string()),
            ..Default::default()
        },
        true,
    )
    .await
    .expect("auto call with off profile skips already-evaluated threads");
    assert_eq!(auto_off.total_candidates, 0);
    assert_eq!(auto_off.active_profile, "off");

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn classify_backlog_with_sink_filters_by_thread_ids_and_handles_off_cleanly() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let _ = read_full_http_request(&mut stream).await;
            let resp_body = serde_json::json!({
                "request_id": "req-filtered",
                "provider_id": "mock-jev",
                "model": "clef-flash",
                "label": "receipts",
                "confidence": 0.92,
                "scores": [{ "label": "receipts", "probability": 0.92 }],
                "latency_ms": 5,
                "leaves_device": false
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-backlog-ids-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    seed_test_account_and_threads(&state);
    let sink = RecordingEventSink::default();

    // Filter to just `thr-uncat-html` plus already-classified `thr-cat-1`:
    // should classify ONLY `thr-uncat-html`, skipping `thr-cat-1` and ignoring `thr-uncat-1`.
    let batch = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(10),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: Some(vec!["thr-uncat-html".to_string(), "thr-cat-1".to_string()]),
        },
        false,
    )
    .await
    .expect("filtered batch succeeds");

    assert_eq!(batch.total_candidates, 1);
    assert_eq!(batch.classified, 1);
    assert_eq!(batch.categorized, 1);

    let threads = state.db.list_threads(Some("acc-1"), None, 50).unwrap();
    let t1 = threads.iter().find(|t| t.id == "thr-uncat-1").unwrap();
    let t2 = threads.iter().find(|t| t.id == "thr-uncat-html").unwrap();
    assert!(t1.category_id.is_none(), "thr-uncat-1 was not in thread_ids");
    assert!(t2.category_id.is_some(), "thr-uncat-html should be classified");

    // Repeating the same thread_ids batch skips the now-classified thread cleanly.
    let repeat = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(10),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: Some(vec!["thr-uncat-html".to_string()]),
        },
        false,
    )
    .await
    .expect("repeat batch succeeds");
    assert_eq!(repeat.total_candidates, 0);
    assert_eq!(repeat.classified, 0);

    // When profile is 'off', thread_ids auto-classify falls back to notifications locally with 0 HTTP calls.
    let off_batch = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            profile_id: Some("off".to_string()),
            thread_ids: Some(vec!["thr-uncat-1".to_string()]),
            ..Default::default()
        },
        false,
    )
    .await
    .expect("off profile with thread_ids classifies locally without error");
    assert_eq!(off_batch.active_profile, "off");
    assert_eq!(off_batch.total_candidates, 1);
    assert_eq!(off_batch.classified, 1);
    assert_eq!(off_batch.failed, 0);
    let t1_after = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
    assert_eq!(t1_after.thread.category_id.as_deref(), Some("cat-primary"));

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn spam_quarantine_end_to_end_gmail_ai_ops_and_evaluated_other_skip() {
    let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let request_count_srv = Arc::clone(&request_count);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            request_count_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let req_text = read_full_http_request(&mut stream).await.unwrap_or_default();
            let (label, confidence) = if req_text.contains("Crypto Scam") {
                ("spam", 0.96)
            } else {
                ("other", 0.30)
            };
            let resp_body = serde_json::json!({
                "request_id": "req-spam-e2e",
                "provider_id": "mock-jev",
                "model": "clef-flash",
                "label": label,
                "confidence": confidence,
                "scores": [{ "label": label, "probability": confidence }],
                "latency_ms": 4,
                "leaves_device": false
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-spam-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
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

    let make_ft = |id: &str, subject: &str, labels: Vec<&str>, offset_secs: i64| {
        let ts = now + chrono::Duration::seconds(offset_secs);
        FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: subject.to_string(),
                snippet: subject.to_string(),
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
                last_message_at: ts,
                message_count: 1,
                label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                decision_signals: None,
                created_at: ts,
                updated_at: ts,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: subject.to_string(),
                snippet: subject.to_string(),
                body_text: Some(subject.to_string()),
                body_html: None,
                sent_at: ts,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                created_at: ts,
            }],
            labels: vec![],
        }
    };

    // Upsert 3 threads: one pre-labeled Gmail SPAM, one incoming AI-spam candidate, one Other candidate.
    storage::upsert_fetched_threads(
        &state.db,
        &[
            make_ft("thr-gmail-spam", "Lottery Winner", vec!["SPAM"], 30),
            make_ft("thr-ai-spam", "Crypto Scam Alert", vec!["INBOX"], 20),
            make_ft("thr-other", "Random Hello", vec!["INBOX"], 10),
        ],
        &[],
    )
    .unwrap();

    let ids_in_folder = |folder: Option<&str>| -> Vec<String> {
        list_threads_with_state(
            &state,
            ListThreadsRequest {
                account_id: Some("acc-1".to_string()),
                folder: folder.map(ToString::to_string),
                limit: Some(50),
                ..Default::default()
            },
        )
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect()
    };

    // 1. Gmail SPAM thread is auto-tagged `cat-spam`, excluded from inbox/archived/starred/all, and ONLY in spam.
    assert_eq!(ids_in_folder(Some("spam")), vec!["thr-gmail-spam"]);
    assert_eq!(ids_in_folder(Some("inbox")), vec!["thr-ai-spam", "thr-other"]);
    assert_eq!(ids_in_folder(Some("all")), vec!["thr-ai-spam", "thr-other"]);
    assert!(ids_in_folder(Some("archived")).is_empty());
    assert!(ids_in_folder(Some("starred")).is_empty());

    let sink = Arc::new(RecordingEventSink::default());

    // 2. Direct classify_thread on Gmail SPAM thread short-circuits with 0 AI network calls!
    let direct = classify_thread_with_sink(
        &state,
        sink.as_ref(),
        ClassifyThreadRequest {
            thread_id: "thr-gmail-spam".to_string(),
            subject: "Lottery Winner".to_string(),
            body_excerpt: "Claim prize".to_string(),
            labels: vec![],
            profile_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(direct.label.as_deref(), Some("spam"));
    assert_eq!(direct.provider_id, "gmail-spam");
    assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 0);

    // 3. Backlog classify skips `thr-gmail-spam`, classifies `thr-ai-spam` -> cat-spam and `thr-other` -> cat-notifications (fallback).
    let first_pass = classify_backlog_with_sink(
        &state,
        sink.as_ref(),
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await
    .unwrap();
    assert_eq!(first_pass.total_candidates, 2);
    assert_eq!(first_pass.classified, 2);
    assert_eq!(first_pass.categorized, 2);
    assert_eq!(first_pass.left_in_other, 0);
    assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

    // AI-classified `thr-ai-spam` is now quarantined out of core Inbox & All Mail into Spam!
    assert_eq!(ids_in_folder(Some("spam")), vec!["thr-gmail-spam", "thr-ai-spam"]);
    assert_eq!(ids_in_folder(Some("inbox")), vec!["thr-other"]);
    assert_eq!(ids_in_folder(Some("all")), vec!["thr-other"]);
    assert_eq!(ids_in_folder(None), vec!["thr-other"]);

    // 4. Subsequent classify_backlog with `reclassify_all = false` MUST skip the evaluated Other thread!
    let second_pass = classify_backlog_with_sink(
        &state,
        sink.as_ref(),
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await
    .unwrap();
    assert_eq!(second_pass.total_candidates, 0);
    assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

    // 5. Explicit `reclassify_all = true` re-evaluates `thr-other` (still skipping spam threads!).
    let reclass = classify_backlog_with_sink(
        &state,
        sink.as_ref(),
        ClassifyBacklogRequest {
            account_id: Some("acc-1".to_string()),
            limit: Some(25),
            reclassify_all: Some(true),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await
    .unwrap();
    assert_eq!(reclass.total_candidates, 1);
    assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 3);

    // 6. MarkSpam moves `thr-other` into Spam; UnmarkSpam moves `thr-other` back into Inbox!
    enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-other".to_string(),
            message_id: None,
            kind: OpKind::MarkSpam,
            payload_json: None,
        },
    )
    .unwrap();
    assert!(ids_in_folder(Some("inbox")).is_empty());
    assert_eq!(
        ids_in_folder(Some("spam")),
        vec!["thr-gmail-spam", "thr-ai-spam", "thr-other"]
    );

    enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-other".to_string(),
            message_id: None,
            kind: OpKind::UnmarkSpam,
            payload_json: None,
        },
    )
    .unwrap();
    assert_eq!(ids_in_folder(Some("inbox")), vec!["thr-other"]);
    assert_eq!(ids_in_folder(Some("spam")), vec!["thr-gmail-spam", "thr-ai-spam"]);

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sender_rules_and_bundle_prefs_commands_roundtrip_and_refile_siblings() {
    let dir = std::env::temp_dir().join(format!("hearth-rules-cmd-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_for_test(
        Arc::new(InMemorySecretStore::new()),
        dir.join("config.toml"),
    );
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

    let make_sender_thread = |id: &str, cat: &str, source: Option<&str>| FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_thread_id: format!("p-{id}"),
            subject: format!("Synthetic update {id}"),
            snippet: "Body".to_string(),
            participants: vec![EmailAddress {
                name: None,
                email: "updates@vendor-demo.example".to_string(),
            }],
            category_id: Some(cat.to_string()),
            sub_category_id: if cat == "cat-updates" {
                Some("cat-notifications".to_string())
            } else {
                None
            },
            sub_classification_source: if cat == "cat-updates" {
                source.map(ToString::to_string)
            } else {
                None
            },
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
            ai_confidence: Some(0.9),
            ai_provider_id: Some("rules".to_string()),
            classification_source: source.map(ToString::to_string),
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: format!("msg-{id}"),
            thread_id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_message_id: format!("pm-{id}"),
            from_addr: EmailAddress {
                name: None,
                email: "updates@vendor-demo.example".to_string(),
            },
            to_addrs: vec![],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: format!("Synthetic update {id}"),
            snippet: "Body".to_string(),
            body_text: Some("Body".to_string()),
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

    storage::upsert_fetched_threads(
        &state.db,
        &[
            make_sender_thread("thr-auto", "cat-updates", Some("rule")),
            make_sender_thread("thr-manual", "cat-social", Some("manual")),
        ],
        &[],
    )
    .unwrap();

    // Fresh DB has zero sender rules, and 'allowlist' source is rejected.
    assert!(list_sender_rules_with_state(&state, None, None)
        .expect("list all sender rules")
        .is_empty());
    assert!(list_sender_rules_with_state(&state, Some("allowlist".to_string()), None).is_err());
    let allowlist_upsert = serde_json::from_value::<UpsertSenderRule>(serde_json::json!({
        "account_id": null,
        "sender_key": "relay.example.com",
        "subject_pattern": null,
        "category_id": "cat-needs-reply",
        "source": "allowlist",
    }));
    assert!(allowlist_upsert.is_err());

    // Upsert correction rule re-files non-manual Updates sibling sub-label and emits thread-updated event,
    // while preserving manual thread untouched.
    let sink = RecordingEventSink::default();
    let created = upsert_sender_rule_with_sink(
        &state,
        &sink,
        UpsertSenderRule {
            account_id: Some("acc-1".to_string()),
            sender_key: "updates@vendor-demo.example".to_string(),
            subject_pattern: None,
            category_id: "cat-receipts".to_string(),
            source: SenderRuleSource::Correction,
        },
    )
    .expect("upsert correction rule");
    assert_eq!(created.category_id, "cat-receipts");
    assert_eq!(created.source, SenderRuleSource::Correction);

    let auto_after = storage::get_fetched_thread(&state.db, "thr-auto").unwrap();
    assert_eq!(auto_after.thread.category_id.as_deref(), Some("cat-updates"));
    assert_eq!(auto_after.thread.sub_category_id.as_deref(), Some("cat-receipts"));
    assert_eq!(
        auto_after.thread.sub_classification_source.as_deref(),
        Some(hearth_core::CLASSIFICATION_SOURCE_SENDER_RULE)
    );
    let manual_after = storage::get_fetched_thread(&state.db, "thr-manual").unwrap();
    assert_eq!(manual_after.thread.category_id.as_deref(), Some("cat-social"));
    assert_eq!(
        manual_after.thread.classification_source.as_deref(),
        Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL)
    );
    {
        let events = sink.thread_updated.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].thread_id, "thr-auto");
        assert_eq!(events[0].reason, "sender_rule_refiled");
    }

    // Delete rule works and is idempotent.
    delete_sender_rule_with_state(&state, created.id.clone()).unwrap();
    delete_sender_rule_with_state(&state, created.id).unwrap();
    let corrections = list_sender_rules_with_state(
        &state,
        Some("correction".to_string()),
        Some("acc-1".to_string()),
    )
    .unwrap();
    assert!(corrections.is_empty());

    // Bundle prefs roundtrip: robinhood.com enabled by default, can toggle and add new sender.
    let prefs = list_sender_bundle_prefs_with_state(&state).unwrap();
    assert!(prefs.iter().any(|p| p.sender_key == "robinhood.com" && p.enabled));
    let disabled = set_sender_bundle_enabled_with_state(
        &state,
        "robinhood.com".to_string(),
        false,
        None,
    )
    .unwrap();
    assert!(!disabled.enabled);
    let added = set_sender_bundle_enabled_with_state(
        &state,
        "alerts.synthetic-demo.example".to_string(),
        true,
        Some("Synthetic Alerts".to_string()),
    )
    .unwrap();
    assert!(added.enabled);
    assert_eq!(added.display_name.as_deref(), Some("Synthetic Alerts"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn move_category_enqueue_and_undo_emit_events_for_moved_and_sibling_threads() {
    let dir = std::env::temp_dir().join(format!("hearth-move-ev-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_for_test(
        Arc::new(InMemorySecretStore::new()),
        dir.join("config.toml"),
    );
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "user@example.com".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();

    let make_sib = |id: &str| FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_thread_id: format!("p-{id}"),
            subject: format!("Order notice {id}"),
            snippet: "Body".to_string(),
            participants: vec![EmailAddress {
                name: None,
                email: "orders@shop-demo.example".to_string(),
            }],
            category_id: Some("cat-updates".to_string()),
            sub_category_id: Some("cat-notifications".to_string()),
            sub_classification_source: Some("rule".to_string()),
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
            ai_confidence: Some(0.9),
            ai_provider_id: Some("rules".to_string()),
            classification_source: Some("rule".to_string()),
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: format!("msg-{id}"),
            thread_id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_message_id: format!("pm-{id}"),
            from_addr: EmailAddress {
                name: None,
                email: "orders@shop-demo.example".to_string(),
            },
            to_addrs: vec![],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: format!("Order notice {id}"),
            snippet: "Body".to_string(),
            body_text: Some("Body".to_string()),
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

    storage::upsert_fetched_threads(&state.db, &[make_sib("thr-s1"), make_sib("thr-s2")], &[])
        .unwrap();

    let sink = Arc::new(RecordingEventSink::default());
    let op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-s1".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({
                "category_id": "cat-receipts"
            })),
        },
    )
    .expect("enqueue move_category");

    {
        let events = sink.thread_updated.lock().unwrap();
        let ids: Vec<&str> = events.iter().map(|e| e.thread_id.as_str()).collect();
        assert!(ids.contains(&"thr-s1"));
        assert!(ids.contains(&"thr-s2"));
    }

    sink.thread_updated.lock().unwrap().clear();
    undo_op_with_sink(&state, Arc::clone(&sink) as Arc<dyn HearthEventSink>, op.id)
        .expect("undo move_category");

    {
        let events = sink.thread_updated.lock().unwrap();
        let ids: Vec<&str> = events.iter().map(|e| e.thread_id.as_str()).collect();
        assert!(ids.contains(&"thr-s1"));
        assert!(ids.contains(&"thr-s2"));
    }
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-s1")
            .unwrap()
            .thread
            .sub_category_id
            .as_deref(),
        Some("cat-notifications")
    );
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-s2")
            .unwrap()
            .thread
            .sub_category_id
            .as_deref(),
        Some("cat-notifications")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn classify_pipeline_enforces_domain_only_prompt_zero_network_rules_and_manual_preservation() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let captured_srv = Arc::clone(&captured);

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let req = read_full_http_request(&mut stream).await.unwrap_or_default();
            captured_srv.lock().unwrap().push(req);
            let resp_body = serde_json::json!({
                "request_id": "req-domain-check",
                "provider_id": "mock-jev",
                "model": "clef-flash",
                "label": "primary",
                "confidence": 0.95,
                "scores": [{ "label": "primary", "probability": 0.95 }],
                "latency_ms": 6,
                "leaves_device": false
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-pipe-v4-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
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

    storage::upsert_fetched_threads(
        &state.db,
        &[
            // 1. Deterministic shipping rule -> MUST NOT hit model.
            FetchedThread {
                thread: Thread {
                    id: "thr-rule-usps".to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: "p-usps".to_string(),
                    subject: "USPS Informed Delivery: Out for delivery today".to_string(),
                    snippet: "Package arriving soon.".to_string(),
                    participants: vec![EmailAddress {
                        name: None,
                        email: "informeddelivery@usps.com".to_string(),
                    }],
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
                    id: "msg-usps".to_string(),
                    thread_id: "thr-rule-usps".to_string(),
                    account_id: "acc-1".to_string(),
                    provider_message_id: "pm-usps".to_string(),
                    from_addr: EmailAddress {
                        name: None,
                        email: "informeddelivery@usps.com".to_string(),
                    },
                    to_addrs: vec![],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: "USPS Informed Delivery: Out for delivery today".to_string(),
                    snippet: "Package arriving soon.".to_string(),
                    body_text: Some("Package arriving soon.".to_string()),
                    body_html: None,
                    sent_at: now,
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: Some(serde_json::json!({ "Precedence": "bulk" })),
                    label_ids: vec!["INBOX".to_string()],
                    created_at: now,
                }],
                labels: vec![],
            },
            // 2. Human thread with a prior user reply -> hits model with domain ONLY (never full email).
            FetchedThread {
                thread: Thread {
                    id: "thr-human-replied".to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: "p-human".to_string(),
                    subject: "Project kickoff notes".to_string(),
                    snippet: "Can we confirm Tuesday at 10am?".to_string(),
                    participants: vec![
                        EmailAddress {
                            name: Some("Jordan".to_string()),
                            email: "jordan.smith@partner-demo.example".to_string(),
                        },
                        EmailAddress {
                            name: Some("User".to_string()),
                            email: "user@example.com".to_string(),
                        },
                    ],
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
                    last_message_at: now - chrono::Duration::seconds(5),
                    message_count: 2,
                    label_ids: vec!["INBOX".to_string(), "SENT".to_string()],
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    decision_signals: None,
                    created_at: now - chrono::Duration::seconds(60),
                    updated_at: now - chrono::Duration::seconds(5),
                },
                messages: vec![
                    hearth_core::Message {
                        id: "msg-human-1".to_string(),
                        thread_id: "thr-human-replied".to_string(),
                        account_id: "acc-1".to_string(),
                        provider_message_id: "pm-human-1".to_string(),
                        from_addr: EmailAddress {
                            name: Some("User".to_string()),
                            email: "user@example.com".to_string(),
                        },
                        to_addrs: vec![],
                        cc_addrs: vec![],
                        bcc_addrs: vec![],
                        subject: "Project kickoff notes".to_string(),
                        snippet: "Sounds great!".to_string(),
                        body_text: Some("Sounds great!".to_string()),
                        body_html: None,
                        sent_at: now - chrono::Duration::seconds(60),
                        is_unread: false,
                        is_draft: false,
                        has_attachments: false,
                        headers_json: None,
                        label_ids: vec!["SENT".to_string()],
                        created_at: now - chrono::Duration::seconds(60),
                    },
                    hearth_core::Message {
                        id: "msg-human-2".to_string(),
                        thread_id: "thr-human-replied".to_string(),
                        account_id: "acc-1".to_string(),
                        provider_message_id: "pm-human-2".to_string(),
                        from_addr: EmailAddress {
                            name: Some("Jordan".to_string()),
                            email: "jordan.smith@partner-demo.example".to_string(),
                        },
                        to_addrs: vec![],
                        cc_addrs: vec![],
                        bcc_addrs: vec![],
                        subject: "Re: Project kickoff notes".to_string(),
                        snippet: "Can we confirm Tuesday at 10am?".to_string(),
                        body_text: Some("Can we confirm Tuesday at 10am?".to_string()),
                        body_html: None,
                        sent_at: now - chrono::Duration::seconds(5),
                        is_unread: true,
                        is_draft: false,
                        has_attachments: false,
                        headers_json: None,
                        label_ids: vec!["INBOX".to_string()],
                        created_at: now - chrono::Duration::seconds(5),
                    },
                ],
                labels: vec![],
            },
            // 3. Manually moved thread -> MUST NOT be touched by reclassify_all / v4 reclassify.
            FetchedThread {
                thread: Thread {
                    id: "thr-manual-lock".to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: "p-manual".to_string(),
                    subject: "USPS Informed Delivery: Out for delivery today".to_string(),
                    snippet: "Manually filed into Receipts.".to_string(),
                    participants: vec![EmailAddress {
                        name: None,
                        email: "informeddelivery@usps.com".to_string(),
                    }],
                    category_id: Some("cat-updates".to_string()),
                    sub_category_id: Some("cat-receipts".to_string()),
                    sub_classification_source: Some("manual".to_string()),
                    needs_reply: false,
                    needs_reply_source: None,
                    is_unread: false,
                    is_starred: false,
                    is_archived: false,
                    is_trashed: false,
                    snoozed_until: None,
                    last_message_at: now - chrono::Duration::seconds(10),
                    message_count: 1,
                    label_ids: vec!["INBOX".to_string()],
                    ai_confidence: Some(1.0),
                    ai_provider_id: Some("manual".to_string()),
                    classification_source: Some("manual".to_string()),
                    decision_signals: None,
                    created_at: now - chrono::Duration::seconds(10),
                    updated_at: now - chrono::Duration::seconds(10),
                },
                messages: vec![],
                labels: vec![],
            },
        ],
        &[],
    )
    .unwrap();

    let sink = RecordingEventSink::default();
    state
        .db
        .set_metadata(hearth_core::METADATA_NEEDS_V4_RECLASSIFY, "1")
        .unwrap();

    let summary = run_v4_reclassify_if_needed(&state, &sink)
        .await
        .expect("v4 reclassify succeeds")
        .expect("v4 reclassify ran");
    assert_eq!(summary.total_candidates, 2, "manual thread must be excluded");
    assert_eq!(summary.classified, 2);
    assert_eq!(summary.failed, 0);
    assert!(
        !state.db.needs_v4_reclassify().unwrap(),
        "v4 reclassify flag must be cleared on success"
    );

    // Only 1 HTTP model call (thr-human-replied); thr-rule-usps was decided locally with 0 network calls!
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 1);
    assert!(reqs[0].contains("Sender-Domain: partner-demo.example"));
    assert!(reqs[0].contains("Bulk: false"));
    assert!(reqs[0].contains("User-Replied: true"));
    assert!(
        !reqs[0].contains("jordan.smith@partner-demo.example"),
        "full sender address must never be sent to the model"
    );
    assert_eq!(state.db.list_network_log(20).unwrap().len(), 1);

    // Verify persisted categories and sources.
    let usps = storage::get_fetched_thread(&state.db, "thr-rule-usps").unwrap();
    assert_eq!(usps.thread.category_id.as_deref(), Some("cat-updates"));
    assert_eq!(usps.thread.sub_category_id.as_deref(), Some("cat-shipping"));
    assert_eq!(usps.thread.sub_classification_source.as_deref(), Some("rule"));

    let human = storage::get_fetched_thread(&state.db, "thr-human-replied").unwrap();
    assert_eq!(human.thread.category_id.as_deref(), Some("cat-primary"));
    assert_eq!(human.thread.classification_source.as_deref(), Some("model"));
    assert!(human.thread.needs_reply);

    let manual = storage::get_fetched_thread(&state.db, "thr-manual-lock").unwrap();
    assert_eq!(manual.thread.category_id.as_deref(), Some("cat-updates"));
    assert_eq!(manual.thread.sub_category_id.as_deref(), Some("cat-receipts"));
    assert_eq!(manual.thread.classification_source.as_deref(), Some("manual"));

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn revert_move_category_sender_rule_command_keeps_moved_thread_and_restores_siblings() {
    let dir = std::env::temp_dir().join(format!("hearth-rev-rule-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_for_test(
        Arc::new(InMemorySecretStore::new()),
        dir.join("config.toml"),
    );
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "user@example.com".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();

    let make_sib = |id: &str| FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_thread_id: format!("p-{id}"),
            subject: format!("Weekly notice {id}"),
            snippet: "Body".to_string(),
            participants: vec![EmailAddress {
                name: None,
                email: "notices@vendor-demo.example".to_string(),
            }],
            category_id: Some("cat-updates".to_string()),
            sub_category_id: Some("cat-notifications".to_string()),
            sub_classification_source: Some("rule".to_string()),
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
            ai_confidence: Some(0.9),
            ai_provider_id: Some("rules".to_string()),
            classification_source: Some("rule".to_string()),
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: format!("msg-{id}"),
            thread_id: id.to_string(),
            account_id: "acc-1".to_string(),
            provider_message_id: format!("pm-{id}"),
            from_addr: EmailAddress {
                name: None,
                email: "notices@vendor-demo.example".to_string(),
            },
            to_addrs: vec![],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: format!("Weekly notice {id}"),
            snippet: "Body".to_string(),
            body_text: Some("Body".to_string()),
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

    storage::upsert_fetched_threads(
        &state.db,
        &[make_sib("thr-primary"), make_sib("thr-sibling")],
        &[],
    )
    .unwrap();

    let sink = Arc::new(RecordingEventSink::default());
    let op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        EnqueueOpRequest {
            account_id: "acc-1".to_string(),
            thread_id: "thr-primary".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({ "category_id": "cat-receipts" })),
        },
    )
    .expect("enqueue move_category");

    // Both primary and sibling moved inside Updates, and correction rule exists.
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-sibling")
            .unwrap()
            .thread
            .sub_category_id
            .as_deref(),
        Some("cat-receipts")
    );
    assert_eq!(
        list_sender_rules_with_state(&state, Some("correction".to_string()), Some("acc-1".to_string()))
            .unwrap()
            .len(),
        1
    );

    // Revert only the sender rule + sibling re-file ("Only this thread").
    sink.thread_updated.lock().unwrap().clear();
    let reverted = revert_move_category_sender_rule_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        op.id,
    )
    .expect("revert sender rule succeeds");

    assert_eq!(reverted.len(), 1);
    assert_eq!(reverted[0].thread_id, "thr-sibling");
    {
        let emitted = sink.thread_updated.lock().unwrap();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].thread_id, "thr-sibling");
    }
    // Primary thread remains manually moved in Updates > cat-receipts; sibling restored; rule deleted.
    let primary = storage::get_fetched_thread(&state.db, "thr-primary").unwrap();
    assert_eq!(primary.thread.category_id.as_deref(), Some("cat-updates"));
    assert_eq!(primary.thread.sub_category_id.as_deref(), Some("cat-receipts"));
    assert_eq!(
        primary.thread.sub_classification_source.as_deref(),
        Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL)
    );
    let sibling = storage::get_fetched_thread(&state.db, "thr-sibling").unwrap();
    assert_eq!(sibling.thread.category_id.as_deref(), Some("cat-updates"));
    assert_eq!(sibling.thread.sub_category_id.as_deref(), Some("cat-notifications"));
    assert!(
        list_sender_rules_with_state(&state, Some("correction".to_string()), Some("acc-1".to_string()))
            .unwrap()
            .is_empty()
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn run_v4_reclassify_keeps_flag_on_partial_model_failure_and_clears_when_complete() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    // Always return 500 to simulate a broken model mid-batch after rule-decided threads succeed.
    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let _ = read_full_http_request(&mut stream).await;
            let body = r#"{"error":"upstream unavailable"}"#;
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-v4-partial-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "user@example.com".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();

    let make_msg_thread = |id: &str, from: &str, subject: &str, offset_secs: i64| {
        let ts = now + chrono::Duration::seconds(offset_secs);
        FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: subject.to_string(),
                snippet: "Body".to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: from.to_string(),
                }],
                category_id: Some("cat-updates".to_string()),
                sub_category_id: Some("cat-notifications".to_string()),
                sub_classification_source: Some("fallback".to_string()),
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: ts,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: Some("fallback".to_string()),
                decision_signals: None,
                created_at: ts,
                updated_at: ts,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: from.to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: subject.to_string(),
                snippet: "Body".to_string(),
                body_text: Some("Body".to_string()),
                body_html: None,
                sent_at: ts,
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: ts,
            }],
            labels: vec![],
        }
    };

    // 1 rule-decided thread (newest), 2 human threads that trigger 500 fail-fast, 1 older rule thread after the break.
    storage::upsert_fetched_threads(
        &state.db,
        &[
            make_msg_thread("thr-r1", "informeddelivery@usps.com", "USPS Informed Delivery: Out for delivery today", 40),
            make_msg_thread("thr-h1", "alice@partner-demo.example", "Quick question about schedule", 30),
            make_msg_thread("thr-h2", "bob@partner-demo.example", "Following up on notes", 20),
            make_msg_thread("thr-r2", "pkginfo@ups.com", "Your package has shipped", 10),
        ],
        &[],
    )
    .unwrap();

    let sink = RecordingEventSink::default();
    state
        .db
        .set_metadata(hearth_core::METADATA_NEEDS_V4_RECLASSIFY, "1")
        .unwrap();

    let partial = run_v4_reclassify_if_needed(&state, &sink)
        .await
        .expect("partial run returns Ok")
        .expect("v4 reclassify executed");
    assert_eq!(partial.classified, 1);
    assert_eq!(partial.failed, 2);
    assert!(
        state.db.needs_v4_reclassify().unwrap(),
        "flag MUST stay set when partial failure aborted mid-batch"
    );

    // Switching to 'off' completes all remaining threads with 0 failures and clears the flag.
    let mut off_cfg = state.read_config().unwrap();
    off_cfg.classifier.active = "off".to_string();
    state.update_config(off_cfg).unwrap();

    let completed = run_v4_reclassify_if_needed(&state, &sink)
        .await
        .expect("off run succeeds")
        .expect("v4 reclassify retried");
    assert_eq!(completed.failed, 0);
    assert_eq!(completed.classified, 4);
    assert!(
        !state.db.needs_v4_reclassify().unwrap(),
        "flag MUST clear once full v4 reclassify completes with 0 failures"
    );
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-r2")
            .unwrap()
            .thread
            .sub_category_id
            .as_deref(),
        Some("cat-shipping")
    );

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn fresh_default_and_keyless_cloud_configs_never_send_mail_to_cloud_hosts() {
    let dir = std::env::temp_dir().join(format!("hearth-cloud-guard-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets.clone(), cfg_path);
    seed_test_account_and_threads(&state);
    let sink = RecordingEventSink::default();

    // 1. Fresh default config: classifier is local (never Jev Cloud), drafting is off,
    //    and zero cloud network_log entries are ever written.
    let default_cfg = state.read_config().unwrap();
    assert_eq!(default_cfg.classifier.active, "local");
    assert!(
        !default_cfg.classifier.fallback.iter().any(|p| p == "jev"),
        "fresh default config must not fall back to cloud 'jev'"
    );
    assert_eq!(default_cfg.drafting.active, "off");

    let draft_off = generate_draft_with_sink(
        &state,
        &sink,
        DraftRequest {
            request_id: "req-default-off".to_string(),
            account_id: "acc-1".to_string(),
            thread_id: Some("thr-uncat-1".to_string()),
            prompt: "Suggest a reply".to_string(),
            thread_context: Some("Synthetic private message body".to_string()),
            ..DraftRequest::default()
        },
    )
    .await;
    assert!(draft_off.is_err());
    assert!(state.db.list_network_log(50).unwrap().is_empty());

    // 2. Cloud classifier ('jev') and cloud drafting ('cloud-openai') with NO API key entered
    //    (and then with whitespace-only API key): ZERO outbound HTTP calls, ZERO mail text sent,
    //    ZERO network_log entries across classify_thread, classify_backlog, check_classifier_health,
    //    and generate_draft (auto-suggest / reply).
    let mut cloud_cfg = default_cfg.clone();
    cloud_cfg.classifier.active = "jev".to_string();
    cloud_cfg.classifier.fallback = vec![];
    cloud_cfg.drafting.profiles.insert(
        "cloud-openai".to_string(),
        hearth_core::DraftProfile {
            kind: hearth_core::DraftProfileKind::OpenaiCompatible,
            base_url: Some("https://api.openai.com/v1".to_string()),
            model: Some("gpt-4o-mini".to_string()),
            keychain_item: Some("hearth.openai".to_string()),
        },
    );
    cloud_cfg.drafting.active = "cloud-openai".to_string();
    cloud_cfg.drafting.fallback = vec![];
    state.update_config(cloud_cfg).unwrap();

    for secret_val in [None, Some("   ")] {
        if let Some(val) = secret_val {
            secrets.set_secret("hearth.jev", val).unwrap();
            secrets.set_secret("hearth.openai", val).unwrap();
        } else {
            let _ = secrets.delete_secret("hearth.jev");
            let _ = secrets.delete_secret("hearth.openai");
        }

        let cls_resp = classify_thread_with_sink(
            &state,
            &sink,
            ClassifyThreadRequest {
                thread_id: "thr-uncat-1".to_string(),
                subject: "Synthetic private subject".to_string(),
                body_excerpt: "Synthetic private body that must never leave the Mac".to_string(),
                labels: vec![],
                profile_id: None,
            },
        )
        .await
        .expect("keyless cloud classifier falls back locally without error");
        assert_eq!(cls_resp.label.as_deref(), Some("primary"));
        assert!(!cls_resp.leaves_device);

        let backlog = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(10),
                reclassify_all: Some(true),
                profile_id: Some("jev".to_string()),
                thread_ids: None,
            },
            false,
        )
        .await
        .expect("keyless cloud backlog classifies locally");
        assert_eq!(backlog.failed, 0);

        let health = check_classifier_health_with_sink(&state, &sink, Some("jev".to_string()))
            .await
            .expect("health check returns unavailable without contacting cloud");
        assert_eq!(health.status, HealthStatus::Unavailable);
        assert!(health
            .message
            .as_deref()
            .is_some_and(|m| m.contains("API key")));

        let draft_err = generate_draft_with_sink(
            &state,
            &sink,
            DraftRequest {
                request_id: format!("req-cloud-nokey-{}", uuid::Uuid::new_v4()),
                account_id: "acc-1".to_string(),
                thread_id: Some("thr-uncat-1".to_string()),
                prompt: "Auto-suggest reply".to_string(),
                thread_context: Some("Synthetic private message body".to_string()),
                ..DraftRequest::default()
            },
        )
        .await
        .expect_err("keyless cloud drafting must be refused before any HTTP call");
        assert!(draft_err.contains("API key"));

        assert!(
            state.db.list_network_log(50).unwrap().is_empty(),
            "zero network_log entries may be created for keyless cloud AI"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ac1_gmail_categories_fixture_places_all_five_tabs_latest_message_wins_and_preserves_manual_override() {
    let dir = std::env::temp_dir().join(format!("hearth-ac1-tabs-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_for_test(
        Arc::new(InMemorySecretStore::new()),
        dir.join("config.toml"),
    );
    let now = Utc::now();

    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-gmail".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex".to_string()),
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
            id: "acc-imap".to_string(),
            provider: MailProviderKind::Imap,
            email: "alex@imap-demo.example".to_string(),
            display_name: Some("Alex IMAP".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now + chrono::Duration::seconds(1),
            updated_at: now + chrono::Duration::seconds(1),
        },
    )
    .unwrap();

    let make_gmail_thread = |id: &str, subject: &str, labels: Vec<&str>| FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: "acc-gmail".to_string(),
            provider_thread_id: format!("p-{id}"),
            subject: subject.to_string(),
            snippet: subject.to_string(),
            participants: vec![EmailAddress {
                name: None,
                email: "sender@example.com".to_string(),
            }],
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
            label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: format!("msg-{id}"),
            thread_id: id.to_string(),
            account_id: "acc-gmail".to_string(),
            provider_message_id: format!("pm-{id}"),
            from_addr: EmailAddress {
                name: None,
                email: "sender@example.com".to_string(),
            },
            to_addrs: vec![],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: subject.to_string(),
            snippet: subject.to_string(),
            body_text: Some(subject.to_string()),
            body_html: None,
            sent_at: now,
            is_unread: true,
            is_draft: false,
            has_attachments: false,
            headers_json: None,
            label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
            created_at: now,
        }],
        labels: vec![],
    };

    // Multi-message thread where older message had CATEGORY_PROMOTIONS and latest has CATEGORY_UPDATES.
    let multi_msg = FetchedThread {
        thread: Thread {
            id: "thr-multi".to_string(),
            account_id: "acc-gmail".to_string(),
            provider_thread_id: "p-multi".to_string(),
            subject: "Order followed by status update".to_string(),
            snippet: "Latest message is in Updates".to_string(),
            participants: vec![EmailAddress {
                name: None,
                email: "orders@example.com".to_string(),
            }],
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
            message_count: 2,
            label_ids: vec![
                "INBOX".to_string(),
                "CATEGORY_PROMOTIONS".to_string(),
                "CATEGORY_UPDATES".to_string(),
            ],
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            decision_signals: None,
            created_at: now - chrono::Duration::hours(2),
            updated_at: now,
        },
        messages: vec![
            hearth_core::Message {
                id: "msg-multi-old".to_string(),
                thread_id: "thr-multi".to_string(),
                account_id: "acc-gmail".to_string(),
                provider_message_id: "pm-multi-old".to_string(),
                from_addr: EmailAddress {
                    name: None,
                    email: "orders@example.com".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Order followed by status update".to_string(),
                snippet: "Old promo".to_string(),
                body_text: Some("Old promo".to_string()),
                body_html: None,
                sent_at: now - chrono::Duration::hours(2),
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "CATEGORY_PROMOTIONS".to_string()],
                created_at: now - chrono::Duration::hours(2),
            },
            hearth_core::Message {
                id: "msg-multi-new".to_string(),
                thread_id: "thr-multi".to_string(),
                account_id: "acc-gmail".to_string(),
                provider_message_id: "pm-multi-new".to_string(),
                from_addr: EmailAddress {
                    name: None,
                    email: "orders@example.com".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Order followed by status update".to_string(),
                snippet: "New update".to_string(),
                body_text: Some("New update".to_string()),
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()],
                created_at: now,
            },
        ],
        labels: vec![],
    };

    storage::upsert_fetched_threads(
        &state.db,
        &[
            make_gmail_thread("thr-p", "Personal hello", vec!["INBOX", "CATEGORY_PERSONAL"]),
            make_gmail_thread("thr-s", "Social invite", vec!["INBOX", "CATEGORY_SOCIAL"]),
            make_gmail_thread("thr-pr", "Weekend sale", vec!["INBOX", "CATEGORY_PROMOTIONS"]),
            make_gmail_thread("thr-u", "Order receipt", vec!["INBOX", "CATEGORY_UPDATES"]),
            make_gmail_thread("thr-f", "Mailing list", vec!["INBOX", "CATEGORY_FORUMS"]),
            make_gmail_thread("thr-none", "Unlabeled inbox", vec!["INBOX"]),
            multi_msg,
        ],
        &[],
    )
    .unwrap();

    let (gmail_src, _) =
        storage::refresh_gmail_categories_for_account(&state.db, "acc-gmail").unwrap();
    assert_eq!(gmail_src, AccountTabSource::Gmail);
    let (imap_src, _) =
        storage::refresh_gmail_categories_for_account(&state.db, "acc-imap").unwrap();
    assert_eq!(imap_src, AccountTabSource::Hearth);

    let sources = list_account_tab_sources_with_state(&state).unwrap();
    assert_eq!(
        sources,
        vec![
            AccountTabSourceInfo {
                account_id: "acc-gmail".to_string(),
                tab_source: AccountTabSource::Gmail,
            },
            AccountTabSourceInfo {
                account_id: "acc-imap".to_string(),
                tab_source: AccountTabSource::Hearth,
            },
        ]
    );

    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-p").unwrap().thread.category_id.as_deref(),
        Some("cat-primary")
    );
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-s").unwrap().thread.category_id.as_deref(),
        Some("cat-social")
    );
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-pr").unwrap().thread.category_id.as_deref(),
        Some("cat-promotions")
    );
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-u").unwrap().thread.category_id.as_deref(),
        Some("cat-updates")
    );
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-f").unwrap().thread.category_id.as_deref(),
        Some("cat-forums")
    );
    // Latest message wins on multi-message thread.
    assert_eq!(
        storage::get_fetched_thread(&state.db, "thr-multi").unwrap().thread.category_id.as_deref(),
        Some("cat-updates")
    );
    // Missing CATEGORY_* falls back to cat-primary with source fallback.
    let unlabeled = storage::get_fetched_thread(&state.db, "thr-none").unwrap().thread;
    assert_eq!(unlabeled.category_id.as_deref(), Some("cat-primary"));
    assert_eq!(
        unlabeled.classification_source.as_deref(),
        Some(hearth_core::CLASSIFICATION_SOURCE_FALLBACK)
    );

    // Local manual override is preserved across subsequent Gmail category refreshes.
    let sink = Arc::new(RecordingEventSink::default());
    enqueue_op_with_sink(
        &state,
        sink,
        EnqueueOpRequest {
            account_id: "acc-gmail".to_string(),
            thread_id: "thr-pr".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({ "category_id": "cat-primary" })),
        },
    )
    .unwrap();
    let _ = storage::refresh_gmail_categories_for_account(&state.db, "acc-gmail").unwrap();
    let manual_after = storage::get_fetched_thread(&state.db, "thr-pr").unwrap().thread;
    assert_eq!(manual_after.category_id.as_deref(), Some("cat-primary"));
    assert_eq!(
        manual_after.classification_source.as_deref(),
        Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL)
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ac4_gmail_categories_on_makes_zero_model_calls_outside_updates() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let captured_srv = Arc::clone(&captured);

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let req = read_full_http_request(&mut stream).await.unwrap_or_default();
            captured_srv.lock().unwrap().push(req);
            let resp_body = serde_json::json!({
                "request_id": "req-ac4",
                "provider_id": "mock-jev",
                "model": "clef-flash",
                "label": "receipts",
                "confidence": 0.91,
                "scores": [{ "label": "receipts", "probability": 0.91 }],
                "latency_ms": 5,
                "leaves_device": false
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("hearth-ac4-gmail-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg_path = dir.join("config.toml");

    let mut cfg = AppConfig::default();
    cfg.classifier.active = "local".to_string();
    cfg.classifier.profiles.insert(
        "local".to_string(),
        hearth_core::ClassifierProfile {
            kind: ClassifierProfileKind::JevCompatible,
            base_url: Some(format!("http://{addr}")),
            model: Some("clef-flash".to_string()),
            keychain_item: None,
        },
    );
    hearth_core::save_config(&cfg_path, &cfg).unwrap();

    let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-gmail-on".to_string(),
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

    let make_t = |id: &str, from: &str, subj: &str, body: &str, cat_lbl: &str| FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: "acc-gmail-on".to_string(),
            provider_thread_id: format!("p-{id}"),
            subject: subj.to_string(),
            snippet: body.to_string(),
            participants: vec![EmailAddress {
                name: None,
                email: from.to_string(),
            }],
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
            label_ids: vec!["INBOX".to_string(), cat_lbl.to_string()],
            ai_confidence: None,
            ai_provider_id: None,
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        },
        messages: vec![hearth_core::Message {
            id: format!("msg-{id}"),
            thread_id: id.to_string(),
            account_id: "acc-gmail-on".to_string(),
            provider_message_id: format!("pm-{id}"),
            from_addr: EmailAddress {
                name: None,
                email: from.to_string(),
            },
            to_addrs: vec![],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: subj.to_string(),
            snippet: body.to_string(),
            body_text: Some(body.to_string()),
            body_html: None,
            sent_at: now,
            is_unread: true,
            is_draft: false,
            has_attachments: false,
            headers_json: None,
            label_ids: vec!["INBOX".to_string(), cat_lbl.to_string()],
            created_at: now,
        }],
        labels: vec![],
    };

    storage::upsert_fetched_threads(
        &state.db,
        &[
            make_t(
                "thr-primary-q",
                "friend@example.com",
                "Dinner Thursday?",
                "Can you make 7pm Thursday?",
                "CATEGORY_PERSONAL",
            ),
            make_t(
                "thr-social",
                "noreply@social-demo.example",
                "Someone replied to your post",
                "View thread activity.",
                "CATEGORY_SOCIAL",
            ),
            make_t(
                "thr-promo",
                "deals@shop-demo.example",
                "Spring clearance event",
                "Save 25% this week.",
                "CATEGORY_PROMOTIONS",
            ),
            make_t(
                "thr-forum",
                "list@forum-demo.example",
                "[dev-list] Weekly discussion",
                "Minutes from today's meeting.",
                "CATEGORY_FORUMS",
            ),
            make_t(
                "thr-upd-ambig",
                "portal@vendor-demo.example",
                "Monthly account summary available",
                "Your monthly summary is ready to view in the portal.",
                "CATEGORY_UPDATES",
            ),
        ],
        &[],
    )
    .unwrap();

    let (tab_src, _) =
        storage::refresh_gmail_categories_for_account(&state.db, "acc-gmail-on").unwrap();
    assert_eq!(tab_src, AccountTabSource::Gmail);

    let sink = RecordingEventSink::default();
    let res = classify_backlog_with_sink(
        &state,
        &sink,
        ClassifyBacklogRequest {
            account_id: Some("acc-gmail-on".to_string()),
            limit: Some(50),
            reclassify_all: Some(false),
            profile_id: None,
            thread_ids: None,
        },
        true,
    )
    .await
    .expect("backlog classify succeeds");
    assert_eq!(res.total_candidates, 5);
    assert_eq!(res.classified, 5);
    assert_eq!(res.failed, 0);

    // AC 4: Exactly ONE model HTTP call — ONLY for `thr-upd-ambig` inside Updates!
    // ZERO calls for Primary, Social, Promotions, or Forums.
    let reqs = captured.lock().unwrap();
    assert_eq!(
        reqs.len(),
        1,
        "expected exactly 1 model call (only ambiguous Updates thread), got {}",
        reqs.len()
    );
    assert!(reqs[0].contains("Monthly account summary available"));
    assert!(!reqs[0].contains("Dinner Thursday"));
    assert!(!reqs[0].contains("Spring clearance"));
    assert!(!reqs[0].contains("dev-list"));

    let classify_logs: Vec<_> = state
        .db
        .list_network_log(50)
        .unwrap()
        .into_iter()
        .filter(|e| e.purpose == hearth_core::NetworkLogPurpose::Classify)
        .collect();
    assert_eq!(classify_logs.len(), 1);

    // Cross-category Needs Reply ran on Primary with 0 model calls!
    let primary_q = storage::get_fetched_thread(&state.db, "thr-primary-q").unwrap().thread;
    assert_eq!(primary_q.category_id.as_deref(), Some("cat-primary"));
    assert!(primary_q.needs_reply);

    let nr_view = list_threads_with_state(
        &state,
        ListThreadsRequest {
            account_id: Some("acc-gmail-on".to_string()),
            category_id: Some("cat-needs-reply".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(nr_view.iter().any(|t| t.id == "thr-primary-q"));

    let upd = storage::get_fetched_thread(&state.db, "thr-upd-ambig").unwrap().thread;
    assert_eq!(upd.category_id.as_deref(), Some("cat-updates"));
    assert_eq!(upd.sub_category_id.as_deref(), Some("cat-receipts"));

    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ac9_move_category_and_set_needs_reply_send_zero_provider_writes_and_support_undo() {
    let dir = std::env::temp_dir().join(format!("hearth-ac9-nowrite-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
    let sink: Arc<dyn HearthEventSink> = Arc::new(RecordingEventSink::default());

    state.fake_provider.clear_applied_ops();
    let provider = state.mail_provider_for(MailProviderKind::Gmail);
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));

    // 1. Top-level tab move on Gmail categories-on account -> local override only, NO sender rule, NO provider op.
    let top_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string(),
            thread_id: "thr-demo-promo-1".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({ "category_id": "cat-primary" })),
        },
    )
    .unwrap();
    assert_eq!(top_op.status, hearth_core::OpStatus::Succeeded);
    engine.drain_due(provider.as_ref()).await.unwrap();
    assert!(
        state.fake_provider.applied_ops().is_empty(),
        "top-level MoveCategory must send ZERO ops to provider"
    );
    assert!(
        list_sender_rules_with_state(
            &state,
            Some("correction".to_string()),
            Some(crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string()),
        )
        .unwrap()
        .is_empty(),
        "Gmail top-level move must create NO sender rule"
    );

    // 2. Updates sub-label move -> creates sender rule, sends ZERO provider ops, undo reverts cleanly.
    let sub_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
            thread_id: "thr-demo-5".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({ "category_id": "cat-receipts" })),
        },
    )
    .unwrap();
    engine.drain_due(provider.as_ref()).await.unwrap();
    assert!(
        state.fake_provider.applied_ops().is_empty(),
        "Updates sub-label MoveCategory must send ZERO ops to provider"
    );
    undo_op_with_sink(&state, Arc::clone(&sink), sub_op.id).unwrap();
    engine.drain_due(provider.as_ref()).await.unwrap();
    assert!(state.fake_provider.applied_ops().is_empty());

    // 3. Toggle Needs Reply flag -> local-only, keeps top-level tab intact, ZERO provider ops, undoable.
    let nr_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
            thread_id: "thr-demo-5".to_string(),
            message_id: None,
            kind: OpKind::SetNeedsReply,
            payload_json: Some(serde_json::json!({ "needs_reply": true })),
        },
    )
    .unwrap();
    engine.drain_due(provider.as_ref()).await.unwrap();
    assert!(state.fake_provider.applied_ops().is_empty());
    let flagged = storage::get_fetched_thread(&state.db, "thr-demo-5").unwrap().thread;
    assert_eq!(flagged.category_id.as_deref(), Some("cat-updates"));
    assert!(flagged.needs_reply);
    undo_op_with_sink(&state, Arc::clone(&sink), nr_op.id).unwrap();
    let unflagged = storage::get_fetched_thread(&state.db, "thr-demo-5").unwrap().thread;
    assert!(!unflagged.needs_reply);

    // 4. Updates > Notifications query returns all 7 synthetic Robinhood alerts (AC 6).
    let rh_notif = list_threads_with_state(
        &state,
        ListThreadsRequest {
            account_id: Some(crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string()),
            category_id: Some("cat-updates".to_string()),
            sub_category_id: Some("cat-notifications".to_string()),
            limit: Some(50),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(
        rh_notif
            .iter()
            .filter(|t| t.id.starts_with("thr-demo-rh-"))
            .count()
            >= 7
    );

    // 5. Spam moves STILL propagate to the provider!
    enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
            thread_id: "thr-demo-5".to_string(),
            message_id: None,
            kind: OpKind::MarkSpam,
            payload_json: None,
        },
    )
    .unwrap();
    engine.drain_due(provider.as_ref()).await.unwrap();
    assert!(state
        .fake_provider
        .applied_ops()
        .iter()
        .any(|(_, kind)| *kind == OpKind::MarkSpam));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn needs_reply_auto_clears_on_reply_sync_and_reflags_on_incoming() {
    use chrono::Duration;
    use hearth_core::{
        Account, EmailAddress, FetchedThread, MailProviderKind, Message, Thread,
        CLASSIFICATION_SOURCE_MANUAL, CLASSIFICATION_SOURCE_REPLIED, PRIMARY_CATEGORY_ID,
    };

    let dir = std::env::temp_dir().join(format!("hearth-nr-auto-{}", uuid::Uuid::new_v4()));
    let state = AppState::in_memory_for_test(
        Arc::new(InMemorySecretStore::new()),
        dir.join("config.toml"),
    );
    let sink = NoopEventSink;
    let t0 = chrono::DateTime::parse_from_rfc3339("2026-12-17T10:00:00Z")
        .unwrap()
        .with_timezone(&Utc);

    let account = Account {
        id: "acc-nr".to_string(),
        provider: MailProviderKind::Gmail,
        email: "me@example.com".to_string(),
        display_name: Some("Me".to_string()),
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: None,
        created_at: t0,
        updated_at: t0,
    };
    storage::upsert_account(&state.db, &account).unwrap();

    let make_msg = |id: &str, tid: &str, from: &str, body: &str, at, is_draft: bool, labels: Vec<&str>| Message {
        id: id.to_string(),
        thread_id: tid.to_string(),
        account_id: account.id.clone(),
        provider_message_id: format!("p-{id}"),
        from_addr: EmailAddress {
            name: None,
            email: from.to_string(),
        },
        to_addrs: vec![],
        cc_addrs: vec![],
        bcc_addrs: vec![],
        subject: "Quick question?".to_string(),
        snippet: body.to_string(),
        body_text: Some(body.to_string()),
        body_html: None,
        sent_at: at,
        is_unread: !is_draft && from != "me@example.com",
        is_draft,
        has_attachments: false,
        headers_json: None,
        label_ids: labels.into_iter().map(ToString::to_string).collect(),
        created_at: at,
    };

    let make_thread = |id: &str, pid: &str, at, needs_reply: bool, src: Option<&str>| Thread {
        id: id.to_string(),
        account_id: account.id.clone(),
        provider_thread_id: pid.to_string(),
        subject: "Quick question?".to_string(),
        snippet: "Can you confirm?".to_string(),
        participants: vec![],
        category_id: Some(PRIMARY_CATEGORY_ID.to_string()),
        classification_source: Some("gmail_category".to_string()),
        sub_category_id: None,
        sub_classification_source: None,
        needs_reply,
        needs_reply_source: src.map(ToString::to_string),
        is_unread: true,
        is_starred: false,
        is_archived: false,
        is_trashed: false,
        snoozed_until: None,
        last_message_at: at,
        message_count: 1,
        ai_confidence: Some(0.9),
        ai_provider_id: Some("local".to_string()),
        label_ids: vec!["INBOX".to_string()],
        decision_signals: None,
        created_at: t0,
        updated_at: at,
    };

    // 1. Seed flagged thread with an incoming message, then clear via `clear_needs_reply_on_reply`.
    let m1 = make_msg("m1", "thr-1", "alice@example.com", "Can you confirm?", t0, false, vec!["INBOX"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-1", "pt-1", t0, true, Some("rule")),
            messages: vec![m1.clone()],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();

    let cleared = storage::clear_needs_reply_on_reply(&state.db, &account.id, None, Some("pt-1")).unwrap();
    assert_eq!(cleared, Some(("thr-1".to_string(), Some(PRIMARY_CATEGORY_ID.to_string()))));
    let st = storage::get_thread_needs_reply_state(&state.db, "thr-1").unwrap().unwrap();
    assert!(!st.needs_reply);
    assert_eq!(st.needs_reply_source.as_deref(), Some(CLASSIFICATION_SOURCE_REPLIED));
    assert_eq!(
        storage::clear_needs_reply_on_reply(&state.db, &account.id, Some("thr-1"), None).unwrap(),
        None
    );

    // 2. Sync a user reply from another client on a flagged thread -> auto-clears to `replied`.
    let m2_in = make_msg("m2-in", "thr-2", "bob@example.com", "Ready for review?", t0, false, vec!["INBOX"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-2", "pt-2", t0, true, Some("rule")),
            messages: vec![m2_in.clone()],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    let m2_draft = make_msg("m2-draft", "thr-2", "me@example.com", "WIP...", t0 + Duration::minutes(1), true, vec!["DRAFT"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-2", "pt-2", t0 + Duration::minutes(1), false, None),
            messages: vec![m2_in.clone(), m2_draft.clone()],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    // Draft must NOT clear needs_reply or flip latest_message_is_from_user.
    let st2_draft = storage::get_thread_needs_reply_state(&state.db, "thr-2").unwrap().unwrap();
    assert!(st2_draft.needs_reply);
    let (_, ri_draft) = storage::load_thread_rule_input(&state.db, "thr-2", None, None).unwrap().unwrap();
    assert!(!ri_draft.latest_message_is_from_user);
    assert!(!ri_draft.has_user_sent_message);

    // Now the actual sent reply arrives from another client.
    let m2_out = make_msg("m2-out", "thr-2", "me@example.com", "Looks good!", t0 + Duration::minutes(5), false, vec!["SENT"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-2", "pt-2", t0 + Duration::minutes(5), false, None),
            messages: vec![m2_in.clone(), m2_out.clone()],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    let st2_after = storage::get_thread_needs_reply_state(&state.db, "thr-2").unwrap().unwrap();
    assert!(!st2_after.needs_reply);
    assert_eq!(st2_after.needs_reply_source.as_deref(), Some(CLASSIFICATION_SOURCE_REPLIED));
    let (_, ri_out) = storage::load_thread_rule_input(&state.db, "thr-2", None, None).unwrap().unwrap();
    assert!(ri_out.latest_message_is_from_user);
    assert!(ri_out.has_user_sent_message);

    // 3. Bob replies back -> reconcile_needs_reply_for_threads re-flags `thr-2`.
    let m2_back = make_msg("m2-back", "thr-2", "bob@example.com", "One follow-up question?", t0 + Duration::minutes(10), false, vec!["INBOX"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-2", "pt-2", t0 + Duration::minutes(10), false, None),
            messages: vec![m2_in, m2_out, m2_back],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    let changed = reconcile_needs_reply_for_threads(&state, &sink, &account.id, &["thr-2".to_string()]);
    assert_eq!(changed, 1);
    let st2_back = storage::get_thread_needs_reply_state(&state.db, "thr-2").unwrap().unwrap();
    assert!(st2_back.needs_reply);
    assert_eq!(st2_back.needs_reply_source.as_deref(), Some("rule"));

    // 4. Manual override (off) is preserved by reconcile; manual override (on) newer than reply is preserved on sync.
    let m3_in = make_msg("m3-in", "thr-3", "carol@example.com", "Any update?", t0, false, vec!["INBOX"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-3", "pt-3", t0 + Duration::minutes(20), true, Some(CLASSIFICATION_SOURCE_MANUAL)),
            messages: vec![m3_in.clone()],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    let m3_older_reply = make_msg("m3-out", "thr-3", "me@example.com", "Checking soon", t0 + Duration::minutes(5), false, vec!["SENT"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-3", "pt-3", t0 + Duration::minutes(5), false, None),
            messages: vec![m3_in, m3_older_reply],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    let st3 = storage::get_thread_needs_reply_state(&state.db, "thr-3").unwrap().unwrap();
    assert!(st3.needs_reply, "newer manual flag must survive older synced reply");

    let m4_in = make_msg("m4-in", "thr-4", "dan@example.com", "Thoughts?", t0, false, vec!["INBOX"]);
    storage::upsert_fetched_threads_with_new_messages(
        &state.db,
        &[FetchedThread {
            thread: make_thread("thr-4", "pt-4", t0, false, Some(CLASSIFICATION_SOURCE_MANUAL)),
            messages: vec![m4_in],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
    assert_eq!(
        reconcile_needs_reply_for_threads(&state, &sink, &account.id, &["thr-4".to_string()]),
        0
    );
    assert!(!storage::get_thread_needs_reply_state(&state.db, "thr-4").unwrap().unwrap().needs_reply);

    let _ = std::fs::remove_dir_all(&dir);
}

