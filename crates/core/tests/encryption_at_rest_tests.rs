use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use chrono::{Duration, Utc};
use hearth_core::{
    begin_send_intent, claim_due_send_ex, compute_body_hash, enqueue_send,
    imap_password_secret_key, insert_draft_attachment, inspect_db_file, needs_encryption_migration,
    open_or_migrate_encrypted_db, open_or_migrate_encrypted_db_with_fault_hook,
    open_or_migrate_encrypted_db_with_secrets, reset_encrypted_database,
    reset_encrypted_database_with_secrets, sqlcipher_version, staging_path, ClaimDueSendOutcome,
    Database, DbFileState, DbKey, DbKeyStore, DbOpenStatus, DbUnlockError, DraftAttachmentInsert,
    EmailAddress, ImapAccountConfig, ImapPreset, ImapTlsMode, InMemoryDbKeyStore,
    InMemorySecretStore, KeyLookup, MigrationFaultPoint, MigrationPhase, MigrationProgress,
    NetworkLogEntry, NetworkLogPurpose, NewQueuedSend, NewSendIntent, QueuedSendPayload,
    SecretStore, SecretStoreDbKeyStore, SendQueueKind, SendQueueStatus, SenderRuleSource,
    UpsertSenderRule, DB_ENCRYPTION_KEY_SECRET_KEY, PRIMARY_CATEGORY_ID, SQLITE_PLAINTEXT_HEADER,
};
use rusqlite::{params, Connection, OpenFlags};

fn temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn scan_dir_for_needles(dir: &Path, needles: &[&[u8]]) -> Vec<(PathBuf, String)> {
    let mut hits = Vec::new();
    let entries = std::fs::read_dir(dir).expect("read dir");
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            hits.extend(scan_dir_for_needles(&path, needles));
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        for needle in needles {
            if !needle.is_empty() && bytes.windows(needle.len()).any(|w| w == *needle) {
                hits.push((
                    path.clone(),
                    String::from_utf8_lossy(needle).into_owned(),
                ));
            }
        }
    }
    hits
}

fn seed_full_representative_db(db: &Database) {
    let now = Utc::now();
    let now_str = now.to_rfc3339();
    let now_ts = now.timestamp();

    // 1. accounts (Gmail + IMAP)
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (id, provider, email, display_name, sync_cursor, last_sync_at, created_at, updated_at)
             VALUES ('acc-gmail-1', 'gmail', 'alex@example.com', 'Alex Example', 'history-100', ?1, ?1, ?1)",
            params![now_str],
        )?;
        conn.execute(
            "INSERT INTO accounts (id, provider, email, display_name, sync_cursor, last_sync_at, created_at, updated_at)
             VALUES ('acc-imap-1', 'imap', 'sam@example.com', 'Sam Example', 'uid-55', ?1, ?1, ?1)",
            params![now_str],
        )?;
        Ok(())
    })
    .expect("seed accounts");

    // 2. imap_accounts
    db.upsert_imap_account_config(&ImapAccountConfig {
        account_id: "acc-imap-1".to_string(),
        preset: ImapPreset::Fastmail,
        imap_host: "imap.example.com".to_string(),
        imap_port: 993,
        imap_tls_mode: ImapTlsMode::Tls,
        smtp_host: "smtp.example.com".to_string(),
        smtp_port: 465,
        smtp_tls_mode: ImapTlsMode::Tls,
        username: "sam@example.com".to_string(),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: vec![],
        updated_at: now,
    })
    .expect("upsert imap config");

    // 3. threads, messages (including local draft), labels, thread_labels, message_labels, op_queue,
    //    contact_addresses, contact_events, contact_index_state
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, is_trashed,
                last_message_at, message_count, created_at, updated_at
             ) VALUES (
                'thr-1', 'acc-gmail-1', 'p-thr-1', 'Confidential Q4 Plan Needle-7711',
                'Synthetic snippet body Needle-8822',
                '[{\"name\":\"Pat\",\"email\":\"pat@example.com\"}]',
                ?1, 1, 1, 0, 0, ?2, 2, ?2, ?2
             )",
            params![PRIMARY_CATEGORY_ID, now_str],
        )?;

        // Regular message
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id,
                from_json, to_json, cc_json, bcc_json,
                subject, snippet, body_text, body_html,
                sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
             ) VALUES (
                'msg-1', 'thr-1', 'acc-gmail-1', 'p-msg-1',
                '{\"name\":\"Pat\",\"email\":\"pat@example.com\"}',
                '[{\"name\":\"Alex\",\"email\":\"alex@example.com\"}]',
                '[]', '[]',
                'Confidential Q4 Plan Needle-7711',
                'Synthetic snippet body Needle-8822',
                'Plain text secret message body Needle-9933 from pat@example.com',
                '<p>HTML secret message body Needle-4455</p>',
                ?1, 1, 0, 1, '{\"Message-ID\":\"<m1@example.com>\"}', ?1
             )",
            params![now_str],
        )?;

        // Local-only draft message
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id,
                from_json, to_json, cc_json, bcc_json,
                subject, snippet, body_text, body_html,
                sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
             ) VALUES (
                'draft-local-1', 'thr-1', 'acc-gmail-1', 'local-draft-1',
                '{\"name\":\"Alex\",\"email\":\"alex@example.com\"}',
                '[{\"name\":\"Pat\",\"email\":\"pat@example.com\"}]',
                '[]', '[]',
                'Re: Confidential Q4 Plan Needle-7711',
                'Unsent local draft snippet',
                'Unsent local draft body LocalDraftNeedle-5566',
                NULL,
                ?1, 0, 1, 0, NULL, ?1
             )",
            params![now_str],
        )?;

        // labels, thread_labels, message_labels
        conn.execute(
            "INSERT INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
             VALUES ('lbl-inbox', 'acc-gmail-1', 'INBOX', 'Inbox', 'system', '#2563EB', ?1)",
            params![now_str],
        )?;
        conn.execute(
            "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-1', 'lbl-inbox')",
            [],
        )?;
        conn.execute(
            "INSERT INTO message_labels (message_id, label_id) VALUES ('msg-1', 'lbl-inbox')",
            [],
        )?;

        // op_queue
        conn.execute(
            "INSERT INTO op_queue (
                id, account_id, thread_id, message_id, op_kind, payload_json,
                status, attempts, max_attempts, available_at, created_at, updated_at
             ) VALUES (
                'op-1', 'acc-gmail-1', 'thr-1', 'msg-1', 'star', '{\"starred\":true}',
                'pending', 0, 5, ?1, ?1, ?1
             )",
            params![now_str],
        )?;

        // contact_addresses, contact_events, contact_index_state
        conn.execute(
            "INSERT INTO contact_addresses (
                account_id, email_norm, display_name, first_name_norm, last_name_norm,
                name_source, name_seen_at, sent_to_count, received_from_count, score_weight_ref,
                last_seen_at
             ) VALUES (
                'acc-gmail-1', 'pat@example.com', 'Pat Example', 'pat', 'example',
                'mail', ?1, 3, 5, 4.2, ?1
             )",
            params![now_ts],
        )?;
        conn.execute(
            "INSERT INTO contact_events (
                account_id, message_id, local_message_id, thread_id, email_norm,
                role, weight, event_ts, display_name, is_bulk_signal
             ) VALUES (
                'acc-gmail-1', 'p-msg-1', 'msg-1', 'thr-1', 'pat@example.com',
                'received_from', 1.0, ?1, 'Pat Example', 0
             )",
            params![now_ts],
        )?;
        conn.execute(
            "INSERT INTO contact_index_state (
                account_id, last_indexed_rowid, backfill_complete, indexed_message_count, updated_at
             ) VALUES ('acc-gmail-1', 2, 1, 2, ?1)",
            params![now_ts],
        )?;
        Ok(())
    })
    .expect("seed core tables");

    // 4. sender_rules & sender_bundle_prefs
    db.upsert_sender_rule(&UpsertSenderRule {
        account_id: Some("acc-gmail-1".to_string()),
        sender_key: "billing@example.com".to_string(),
        subject_pattern: Some("invoice".to_string()),
        category_id: "cat-receipts".to_string(),
        source: SenderRuleSource::Correction,
    })
    .expect("upsert sender rule");

    db.set_sender_bundle_enabled("digest.example.com", Some("Example Digest"), true)
        .expect("set bundle pref");

    // 5. app_metadata & draft_sync_accounts
    db.set_metadata("custom_setting_key", "custom_setting_value_123")
        .expect("set app metadata");
    hearth_core::complete_draft_sync_disclosure(db, &[]).expect("seed draft_sync_accounts");

    // 6. network_log
    db.insert_network_log(&NetworkLogEntry {
        id: "net-1".to_string(),
        purpose: NetworkLogPurpose::MailSync,
        provider_id: "gmail".to_string(),
        method: "GET".to_string(),
        host: "gmail.googleapis.com".to_string(),
        path: "/gmail/v1/users/me/messages".to_string(),
        status_code: Some(200),
        bytes_sent: 128,
        bytes_received: 2048,
        duration_ms: 45,
        user_approved: true,
        error: None,
        throttled: false,
        retry_attempt: None,
        repair_count: None,
        created_at: now,
    })
    .expect("record network log");

    // 7. send_intents
    begin_send_intent(
        db,
        NewSendIntent {
            idempotency_key: "intent-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            thread_id: Some("thr-1".to_string()),
            to: vec![EmailAddress {
                name: Some("Pat".to_string()),
                email: "pat@example.com".to_string(),
            }],
            cc: vec![],
            subject: "Queued send subject".to_string(),
            body_hash: compute_body_hash("Queued send subject", "Queued send body", None),
        },
    )
    .expect("begin send intent");

    // 8. draft_attachment_blobs + draft_attachments + send_queue + send_queue_attachments
    let seeded_att = insert_draft_attachment(
        db,
        DraftAttachmentInsert {
            id: Some("draft-att-1".to_string()),
            draft_id: "draft-local-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            file_name: "confidential-attachment.txt".to_string(),
            mime_type: "text/plain".to_string(),
            bytes: b"Confidential attachment bytes AttachmentBlobNeedle-6677".to_vec(),
            is_inline: false,
            content_id: None,
            display_width: None,
            alt_text: None,
            width: None,
            height: None,
            original_bytes: None,
            original_width: None,
            original_height: None,
            use_original_size: false,
        },
    )
    .expect("seed draft attachment");

    enqueue_send(
        db,
        NewQueuedSend {
            id: Some("sq-1".to_string()),
            idempotency_key: "sq-key-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            draft_id: Some("draft-local-1".to_string()),
            kind: SendQueueKind::Reply,
            payload: QueuedSendPayload {
                account_id: "acc-gmail-1".to_string(),
                to: vec![EmailAddress {
                    name: Some("Pat".to_string()),
                    email: "pat@example.com".to_string(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: "Re: Queued reply".to_string(),
                body_text: "Queued reply body text".to_string(),
                body_html: None,
                thread_id: Some("thr-1".to_string()),
                in_reply_to_message_id: Some("msg-1".to_string()),
                attachment_ids: vec![seeded_att.id],
                gmail_draft_id: Some("r-enc-1".to_string()),
                user_confirmed_send: true,
            },
            send_at: now,
            scheduled: false,
        },
    )
    .expect("enqueue send");

    // 8b. Scheduled (queued) + missed scheduled rows with pinned attachments (Phase 3 Send Later).
    let scheduled_att = insert_draft_attachment(
        db,
        DraftAttachmentInsert {
            id: Some("draft-att-sched-1".to_string()),
            draft_id: "draft-sched-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            file_name: "scheduled-brief.txt".to_string(),
            mime_type: "text/plain".to_string(),
            bytes: b"Scheduled attachment secret ScheduledBlobNeedle-7788".to_vec(),
            is_inline: false,
            content_id: None,
            display_width: None,
            alt_text: None,
            width: None,
            height: None,
            original_bytes: None,
            original_width: None,
            original_height: None,
            use_original_size: false,
        },
    )
    .expect("seed scheduled draft attachment");

    let missed_att = insert_draft_attachment(
        db,
        DraftAttachmentInsert {
            id: Some("draft-att-missed-1".to_string()),
            draft_id: "draft-missed-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            file_name: "missed-brief.txt".to_string(),
            mime_type: "text/plain".to_string(),
            bytes: b"Missed attachment secret MissedBlobNeedle-9900".to_vec(),
            is_inline: false,
            content_id: None,
            display_width: None,
            alt_text: None,
            width: None,
            height: None,
            original_bytes: None,
            original_width: None,
            original_height: None,
            use_original_size: false,
        },
    )
    .expect("seed missed draft attachment");

    enqueue_send(
        db,
        NewQueuedSend {
            id: Some("sq-scheduled-1".to_string()),
            idempotency_key: "sq-sched-key-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            draft_id: Some("draft-sched-1".to_string()),
            kind: SendQueueKind::New,
            payload: QueuedSendPayload {
                account_id: "acc-gmail-1".to_string(),
                to: vec![EmailAddress {
                    name: Some("Pat".to_string()),
                    email: "pat@example.com".to_string(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: "Scheduled Send Later Subject SchedNeedle-1122".to_string(),
                body_text: "Scheduled Send Later Body SchedBodyNeedle-3344".to_string(),
                body_html: None,
                thread_id: None,
                in_reply_to_message_id: None,
                attachment_ids: vec![scheduled_att.id],
                gmail_draft_id: None,
                user_confirmed_send: true,
            },
            send_at: now + Duration::hours(2),
            scheduled: true,
        },
    )
    .expect("enqueue scheduled send");

    enqueue_send(
        db,
        NewQueuedSend {
            id: Some("sq-missed-1".to_string()),
            idempotency_key: "sq-missed-key-1".to_string(),
            account_id: "acc-gmail-1".to_string(),
            draft_id: Some("draft-missed-1".to_string()),
            kind: SendQueueKind::New,
            payload: QueuedSendPayload {
                account_id: "acc-gmail-1".to_string(),
                to: vec![EmailAddress {
                    name: Some("Pat".to_string()),
                    email: "pat@example.com".to_string(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: "Missed Scheduled Subject MissedSubjNeedle-5544".to_string(),
                body_text: "Missed Scheduled Body MissedBodyNeedle-6655".to_string(),
                body_html: None,
                thread_id: None,
                in_reply_to_message_id: None,
                attachment_ids: vec![missed_att.id],
                gmail_draft_id: None,
                user_confirmed_send: true,
            },
            send_at: now - Duration::hours(13),
            scheduled: true,
        },
    )
    .expect("enqueue late scheduled send");

    let missed_outcome =
        claim_due_send_ex(db, "sq-missed-1", now, true).expect("mark late scheduled send missed");
    assert!(matches!(
        missed_outcome,
        ClaimDueSendOutcome::MarkedMissed(ref row) if row.status == SendQueueStatus::Missed
    ));

    // Set non-zero PRAGMA user_version so migration preservation is explicitly verified.
    db.with_connection(|conn| {
        conn.pragma_update(None, "user_version", 42i64)?;
        Ok(())
    })
    .expect("set user_version");
}

fn collect_all_table_counts(db: &Database) -> BTreeMap<String, i64> {
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )?;
        let names: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(stmt);
        let mut counts = BTreeMap::new();
        for name in names {
            let quoted = format!("\"{}\"", name.replace('"', "\"\""));
            let count: i64 =
                conn.query_row(&format!("SELECT COUNT(*) FROM {quoted}"), [], |r| r.get(0))?;
            counts.insert(name, count);
        }
        Ok(counts)
    })
    .expect("collect table counts")
}

#[test]
fn fresh_install_creates_encrypted_db_and_reopens_cleanly() {
    let dir = temp_dir("hearth-fresh-enc");
    let db_path = dir.join("hearth.db");
    let secrets = Arc::new(InMemorySecretStore::new());

    assert!(!needs_encryption_migration(&db_path));
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Missing);
    assert!(!sqlcipher_version().unwrap().is_empty());

    // First launch: fresh install
    {
        let opened =
            open_or_migrate_encrypted_db_with_secrets(&db_path, Arc::clone(&secrets) as Arc<dyn SecretStore>, None)
                .expect("fresh install encrypted open");
        assert_eq!(opened.status, DbOpenStatus::FreshInstall);
        assert!(opened.key.is_some());

        // Verify PRAGMA temp_store == MEMORY (2)
        let temp_store: i64 = opened
            .db
            .with_connection(|conn| {
                Ok(conn.pragma_query_value(None, "temp_store", |r| r.get(0))?)
            })
            .unwrap();
        assert_eq!(temp_store, 2, "PRAGMA temp_store must be MEMORY (2)");

        seed_full_representative_db(&opened.db);
    }

    // Key was persisted in secret store under DB_ENCRYPTION_KEY_SECRET_KEY
    assert!(secrets
        .get_secret(DB_ENCRYPTION_KEY_SECRET_KEY)
        .unwrap()
        .is_some());

    // DB header on disk must NOT be plaintext SQLite
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);
    let raw_bytes = std::fs::read(&db_path).unwrap();
    assert!(raw_bytes.len() >= 4096);
    assert_ne!(&raw_bytes[..16], SQLITE_PLAINTEXT_HEADER);

    // Opening with plain unkeyed rusqlite MUST fail
    {
        let unkeyed = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .expect("open handle");
        let res = unkeyed.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
            r.get::<_, i64>(0)
        });
        assert!(
            res.is_err(),
            "plain unkeyed rusqlite connection must fail to read encrypted DB"
        );
    }

    // Second launch: normal encrypted open
    {
        assert!(!needs_encryption_migration(&db_path));
        let reopened = open_or_migrate_encrypted_db_with_secrets(
            &db_path,
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            None,
        )
        .expect("reopen encrypted DB");
        assert_eq!(reopened.status, DbOpenStatus::OpenedEncrypted);
        assert_eq!(reopened.db.list_accounts().unwrap().len(), 2);
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn grep_test_zero_plaintext_bytes_across_all_data_dir_files() {
    let dir = temp_dir("hearth-grep-enc");
    let db_path = dir.join("hearth.db");
    let secrets = Arc::new(InMemorySecretStore::new());

    let needles: &[&[u8]] = &[
        b"Confidential Q4 Plan Needle-7711",
        b"Synthetic snippet body Needle-8822",
        b"Plain text secret message body Needle-9933",
        b"HTML secret message body Needle-4455",
        b"LocalDraftNeedle-5566",
        b"AttachmentBlobNeedle-6677",
        b"ScheduledBlobNeedle-7788",
        b"MissedBlobNeedle-9900",
        b"SchedNeedle-1122",
        b"SchedBodyNeedle-3344",
        b"MissedSubjNeedle-5544",
        b"MissedBodyNeedle-6655",
        b"pat@example.com",
        b"alex@example.com",
        b"sam@example.com",
    ];

    {
        let opened = open_or_migrate_encrypted_db_with_secrets(
            &db_path,
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            None,
        )
        .expect("open encrypted db");
        seed_full_representative_db(&opened.db);

        // Even while DB is open with active WAL/SHM files, ZERO plaintext needles may appear on disk.
        let open_hits = scan_dir_for_needles(&dir, needles);
        assert!(
            open_hits.is_empty(),
            "found plaintext needles while encrypted DB was open: {open_hits:?}"
        );
    }

    // After closing, scan every byte of every file in the data directory.
    let closed_hits = scan_dir_for_needles(&dir, needles);
    assert!(
        closed_hits.is_empty(),
        "found plaintext needles after closing encrypted DB: {closed_hits:?}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn full_table_plaintext_upgrade_preserves_every_row_user_version_and_credentials() {
    let dir = temp_dir("hearth-full-upgrade");
    let db_path = dir.join("hearth.db");

    let expected_counts: BTreeMap<String, i64>;
    {
        let plain_db = Database::open_file(&db_path).expect("create plaintext db");
        seed_full_representative_db(&plain_db);
        expected_counts = collect_all_table_counts(&plain_db);
        // Confirm every single expected table has at least 1 row!
        for table in [
            "accounts",
            "imap_accounts",
            "categories",
            "threads",
            "messages",
            "labels",
            "thread_labels",
            "message_labels",
            "op_queue",
            "network_log",
            "send_intents",
            "send_queue",
            "send_queue_attachments",
            "draft_attachment_blobs",
            "draft_attachments",
            "draft_sync_accounts",
            "sender_rules",
            "sender_bundle_prefs",
            "app_metadata",
            "contact_addresses",
            "contact_events",
            "contact_index_state",
            "schema_migrations",
        ] {
            assert!(
                *expected_counts.get(table).unwrap_or(&0) >= 1,
                "fixture table '{table}' should have at least 1 row"
            );
        }
    }

    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Plaintext);
    assert!(needs_encryption_migration(&db_path));

    // Pre-populate unrelated OAuth / IMAP / AI secrets in the same SecretStore.
    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret("hearth.gmail.acc-gmail-1.tokens", "synthetic-oauth-blob-1")
        .unwrap();
    secrets
        .set_secret(&imap_password_secret_key("acc-imap-1"), "synthetic-imap-pw")
        .unwrap();
    secrets
        .set_secret("hearth.jev", "synthetic-classifier-key")
        .unwrap();

    let phases = Arc::new(Mutex::new(Vec::<MigrationPhase>::new()));
    let phases_cb = Arc::clone(&phases);
    let progress_cb = move |p: MigrationProgress| {
        phases_cb.lock().unwrap().push(p.phase);
    };

    let opened = open_or_migrate_encrypted_db_with_secrets(
        &db_path,
        Arc::clone(&secrets) as Arc<dyn SecretStore>,
        Some(&progress_cb),
    )
    .expect("migrate plaintext DB to encrypted");

    assert_eq!(opened.status, DbOpenStatus::MigratedToEncrypted);
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);
    assert!(!staging_path(&db_path).exists());

    let seen_phases = phases.lock().unwrap().clone();
    assert!(seen_phases.contains(&MigrationPhase::Starting));
    assert!(seen_phases.contains(&MigrationPhase::Checkpointing));
    assert!(seen_phases.contains(&MigrationPhase::Exporting));
    assert!(seen_phases.contains(&MigrationPhase::Verifying));
    assert!(seen_phases.contains(&MigrationPhase::PersistingKey));
    assert!(seen_phases.contains(&MigrationPhase::Swapping));
    assert!(seen_phases.contains(&MigrationPhase::CleaningUp));
    assert!(seen_phases.contains(&MigrationPhase::Completed));

    // Verify user_version preserved
    let uv: i64 = opened
        .db
        .with_connection(|c| Ok(c.pragma_query_value(None, "user_version", |r| r.get(0))?))
        .unwrap();
    assert_eq!(uv, 42, "PRAGMA user_version must be preserved across sqlcipher_export");

    // Verify exact row counts for EVERY table
    let actual_counts = collect_all_table_counts(&opened.db);
    assert_eq!(actual_counts, expected_counts);

    // Spot-check exact contents across tables
    assert_eq!(opened.db.list_accounts().unwrap().len(), 2);
    assert_eq!(
        opened
            .db
            .get_metadata("custom_setting_key")
            .unwrap()
            .as_deref(),
        Some("custom_setting_value_123")
    );
    let draft_body: String = opened
        .db
        .with_connection(|c| {
            Ok(c.query_row(
                "SELECT body_text FROM messages WHERE id = 'draft-local-1'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(draft_body, "Unsent local draft body LocalDraftNeedle-5566");

    // Existing credentials in SecretStore must be untouched
    assert_eq!(
        secrets
            .get_secret("hearth.gmail.acc-gmail-1.tokens")
            .unwrap()
            .as_deref(),
        Some("synthetic-oauth-blob-1")
    );
    assert_eq!(
        secrets
            .get_secret(&imap_password_secret_key("acc-imap-1"))
            .unwrap()
            .as_deref(),
        Some("synthetic-imap-pw")
    );
    assert_eq!(
        secrets.get_secret("hearth.jev").unwrap().as_deref(),
        Some("synthetic-classifier-key")
    );

    drop(opened);

    // Zero plaintext needles left anywhere on disk
    let needles: &[&[u8]] = &[
        b"Confidential Q4 Plan Needle-7711",
        b"Plain text secret message body Needle-9933",
        b"LocalDraftNeedle-5566",
        b"AttachmentBlobNeedle-6677",
        b"ScheduledBlobNeedle-7788",
        b"MissedBlobNeedle-9900",
        b"SchedNeedle-1122",
        b"MissedSubjNeedle-5544",
    ];
    let hits = scan_dir_for_needles(&dir, needles);
    assert!(hits.is_empty(), "plaintext leaked after upgrade: {hits:?}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn uncheckpointed_wal_frames_are_preserved_with_zero_data_loss() {
    let live_dir = temp_dir("hearth-wal-live");
    let snap_dir = temp_dir("hearth-wal-snap");
    let live_db_path = live_dir.join("hearth.db");
    let snap_db_path = snap_dir.join("hearth.db");

    // Create a plaintext DB in WAL mode, disable auto-checkpointing, hold a reader snapshot,
    // write 25 messages into WAL only, and copy DB + WAL + SHM as a crash snapshot.
    {
        let db = Database::open_file(&live_db_path).expect("open plaintext db");
        seed_full_representative_db(&db);
        // Checkpoint baseline so base DB exists cleanly.
        db.with_connection(|c| {
            c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;")?;
            Ok(())
        })
        .unwrap();

        // Hold an active read transaction so SQLite cannot checkpoint subsequent writes into main DB.
        let reader = Connection::open_with_flags(&live_db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .expect("open reader");
        reader.execute_batch("BEGIN DEFERRED; SELECT COUNT(*) FROM messages;").unwrap();

        let now_str = Utc::now().to_rfc3339();
        db.with_connection(|c| {
            for i in 0..25 {
                c.execute(
                    "INSERT INTO messages (
                        id, thread_id, account_id, provider_message_id,
                        from_json, to_json, cc_json, bcc_json,
                        subject, snippet, body_text, sent_at, is_unread, is_draft, has_attachments, created_at
                     ) VALUES (
                        ?1, 'thr-1', 'acc-gmail-1', ?2,
                        '{\"name\":\"Pat\",\"email\":\"pat@example.com\"}',
                        '[{\"name\":\"Alex\",\"email\":\"alex@example.com\"}]',
                        '[]', '[]',
                        ?3, 'wal snippet', ?4, ?5, 1, 0, 0, ?5
                     )",
                    params![
                        format!("wal-msg-{i}"),
                        format!("p-wal-msg-{i}"),
                        format!("WAL Subject {i}"),
                        format!("WAL-Only-Body-Needle-{i:02}"),
                        now_str,
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();

        let live_wal = sidecar_path(&live_db_path, "-wal");
        assert!(live_wal.exists(), "expected non-empty WAL file");
        let wal_bytes = std::fs::read(&live_wal).unwrap();
        assert!(
            wal_bytes
                .windows(b"WAL-Only-Body-Needle-24".len())
                .any(|w| w == b"WAL-Only-Body-Needle-24"),
            "expected uncheckpointed WAL frame to contain WAL-Only-Body-Needle-24"
        );

        // Snapshot live DB + uncheckpointed WAL + SHM into snap_dir before closing reader.
        std::fs::copy(&live_db_path, &snap_db_path).unwrap();
        std::fs::copy(&live_wal, sidecar_path(&snap_db_path, "-wal")).unwrap();
        let live_shm = sidecar_path(&live_db_path, "-shm");
        if live_shm.exists() {
            std::fs::copy(&live_shm, sidecar_path(&snap_db_path, "-shm")).unwrap();
        }

        let _ = reader.execute_batch("COMMIT;");
    }

    // Migrate the snapshot that has uncheckpointed WAL frames!
    let key_store = InMemoryDbKeyStore::new();
    let opened = open_or_migrate_encrypted_db(&snap_db_path, &key_store, None)
        .expect("migrate DB with uncheckpointed WAL");
    assert_eq!(opened.status, DbOpenStatus::MigratedToEncrypted);

    // Every single uncheckpointed WAL message must be present in the encrypted DB!
    let wal_count: i64 = opened
        .db
        .with_connection(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM messages WHERE id LIKE 'wal-msg-%'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(wal_count, 25, "all 25 uncheckpointed WAL frames must survive migration");

    drop(opened);

    // Confirm zero plaintext WAL bytes remain in snap_dir!
    let hits = scan_dir_for_needles(&snap_dir, &[b"WAL-Only-Body-Needle-24", b"WAL-Only-Body-Needle-00"]);
    assert!(hits.is_empty(), "uncheckpointed WAL plaintext leaked on disk: {hits:?}");

    let _ = std::fs::remove_dir_all(&live_dir);
    let _ = std::fs::remove_dir_all(&snap_dir);
}

fn assert_fault_injection_recovers_cleanly(fault_point: MigrationFaultPoint) {
    let dir = temp_dir(&format!("hearth-fault-{fault_point:?}"));
    let db_path = dir.join("hearth.db");

    let expected_counts: BTreeMap<String, i64>;
    {
        let plain_db = Database::open_file(&db_path).expect("create plaintext db");
        seed_full_representative_db(&plain_db);
        expected_counts = collect_all_table_counts(&plain_db);
    }

    // For post-swap fault points, also plant a dummy plaintext -wal sidecar beforehand to prove
    // recovery cleans it up BEFORE SQLCipher opens the swapped encrypted DB!
    if matches!(fault_point, MigrationFaultPoint::AfterSwapBeforeSidecarDelete) {
        std::fs::write(sidecar_path(&db_path, "-wal"), b"stale-plaintext-wal-bytes").unwrap();
    }

    let key_store = InMemoryDbKeyStore::new();
    let hook = move |pt: MigrationFaultPoint| -> std::result::Result<(), String> {
        if pt == fault_point {
            Err(format!("injected crash at {pt:?}"))
        } else {
            Ok(())
        }
    };

    let first_attempt =
        open_or_migrate_encrypted_db_with_fault_hook(&db_path, &key_store, None, Some(&hook));
    assert!(
        first_attempt.is_err(),
        "fault injection at {fault_point:?} should abort first attempt"
    );

    // Verify expected post-crash disk & key invariants before relaunch
    match fault_point {
        MigrationFaultPoint::AfterStagingCreated
        | MigrationFaultPoint::MidExport
        | MigrationFaultPoint::AfterExportBeforeVerify
        | MigrationFaultPoint::AfterVerifyBeforeKeyPersist => {
            assert_eq!(
                inspect_db_file(&db_path).unwrap(),
                DbFileState::Plaintext,
                "original plaintext DB must be untouched at {fault_point:?}"
            );
            assert_eq!(
                key_store.load_key(),
                KeyLookup::NotFound,
                "key must not be persisted yet at {fault_point:?}"
            );
        }
        MigrationFaultPoint::AfterKeyPersistBeforeSwap => {
            assert_eq!(
                inspect_db_file(&db_path).unwrap(),
                DbFileState::Plaintext,
                "DB is still plaintext right before swap"
            );
            assert!(
                matches!(key_store.load_key(), KeyLookup::Found(_)),
                "key must already be persisted BEFORE swap"
            );
            assert!(
                staging_path(&db_path).exists(),
                "verified staging file must exist right before swap"
            );
        }
        MigrationFaultPoint::AfterSwapBeforeSidecarDelete
        | MigrationFaultPoint::AfterSidecarDelete => {
            assert_eq!(
                inspect_db_file(&db_path).unwrap(),
                DbFileState::Encrypted,
                "DB must already be encrypted after swap at {fault_point:?}"
            );
            assert!(matches!(key_store.load_key(), KeyLookup::Found(_)));
        }
    }

    // Relaunch with NO fault hook -> must complete/recover cleanly with ZERO data loss!
    let recovered = open_or_migrate_encrypted_db(&db_path, &key_store, None)
        .unwrap_or_else(|e| panic!("relaunch recovery failed after {fault_point:?}: {e}"));

    match fault_point {
        MigrationFaultPoint::AfterSwapBeforeSidecarDelete
        | MigrationFaultPoint::AfterSidecarDelete => {
            assert_eq!(recovered.status, DbOpenStatus::OpenedEncrypted);
        }
        _ => {
            assert_eq!(recovered.status, DbOpenStatus::MigratedToEncrypted);
        }
    }

    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);
    assert!(
        !staging_path(&db_path).exists(),
        "staging file must be cleaned after recovery from {fault_point:?}"
    );
    assert_eq!(
        collect_all_table_counts(&recovered.db),
        expected_counts,
        "row counts must match identically after recovery from {fault_point:?}"
    );

    let uv: i64 = recovered
        .db
        .with_connection(|c| Ok(c.pragma_query_value(None, "user_version", |r| r.get(0))?))
        .unwrap();
    assert_eq!(uv, 42);

    drop(recovered);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fault_injection_recovers_after_staging_created() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::AfterStagingCreated);
}

#[test]
fn fault_injection_recovers_mid_export() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::MidExport);
}

#[test]
fn fault_injection_recovers_after_export_before_verify() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::AfterExportBeforeVerify);
}

#[test]
fn fault_injection_recovers_after_verify_before_key_persist() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::AfterVerifyBeforeKeyPersist);
}

#[test]
fn fault_injection_recovers_after_key_persist_before_swap() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::AfterKeyPersistBeforeSwap);
}

#[test]
fn fault_injection_recovers_after_swap_before_sidecar_delete() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::AfterSwapBeforeSidecarDelete);
}

#[test]
fn fault_injection_recovers_after_sidecar_delete() {
    assert_fault_injection_recovers_cleanly(MigrationFaultPoint::AfterSidecarDelete);
}

#[test]
fn pre_swap_key_store_failure_falls_back_to_intact_plaintext_and_retries_next_launch() {
    let dir = temp_dir("hearth-fallback");
    let db_path = dir.join("hearth.db");

    {
        let plain_db = Database::open_file(&db_path).unwrap();
        seed_full_representative_db(&plain_db);
    }

    // 1. Key store load error during plaintext upgrade -> PlaintextFallback
    let key_store = InMemoryDbKeyStore::new();
    key_store.set_load_error(Some("keychain locked".to_string()));
    {
        let res = open_or_migrate_encrypted_db(&db_path, &key_store, None)
            .expect("plaintext fallback on load error");
        assert!(matches!(res.status, DbOpenStatus::PlaintextFallback { .. }));
        assert!(res.key.is_none());
        assert_eq!(res.db.list_accounts().unwrap().len(), 2);
    }
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Plaintext);

    // 2. Key store write error during plaintext upgrade -> cleans staging, falls back to plaintext
    key_store.set_load_error(None);
    key_store.set_store_error(Some("keychain write denied".to_string()));
    {
        let res = open_or_migrate_encrypted_db(&db_path, &key_store, None)
            .expect("plaintext fallback on store error");
        assert!(matches!(res.status, DbOpenStatus::PlaintextFallback { .. }));
        assert!(res.key.is_none());
        assert!(!staging_path(&db_path).exists());
        assert_eq!(res.db.list_accounts().unwrap().len(), 2);
    }
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Plaintext);

    // 3. Key store available on next launch -> completes migration cleanly!
    key_store.set_store_error(None);
    {
        let res = open_or_migrate_encrypted_db(&db_path, &key_store, None)
            .expect("migration succeeds once key store available");
        assert_eq!(res.status, DbOpenStatus::MigratedToEncrypted);
        assert!(res.key.is_some());
        assert_eq!(res.db.list_accounts().unwrap().len(), 2);
    }
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unlock_errors_never_modify_encrypted_db_and_recovery_wipe_preserves_credentials() {
    let dir = temp_dir("hearth-unlock-errors");
    let db_path = dir.join("hearth.db");
    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret("hearth.gmail.acc-gmail-1.tokens", "oauth-token-keep-me")
        .unwrap();
    secrets
        .set_secret(&imap_password_secret_key("acc-imap-1"), "imap-pw-keep-me")
        .unwrap();

    // Create encrypted DB and populate data.
    let original_key: DbKey;
    {
        let opened = open_or_migrate_encrypted_db_with_secrets(
            &db_path,
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            None,
        )
        .expect("fresh encrypted DB");
        original_key = opened.key.clone().expect("key present");
        seed_full_representative_db(&opened.db);
    }

    // Checkpoint and snapshot exact encrypted DB file bytes.
    let original_bytes = std::fs::read(&db_path).unwrap();

    // 1. KeyMissing -> Err(DbUnlockError::KeyMissing), DB byte-identical, no new key generated.
    secrets.delete_secret(DB_ENCRYPTION_KEY_SECRET_KEY).unwrap();
    let err_missing = open_or_migrate_encrypted_db_with_secrets(
        &db_path,
        Arc::clone(&secrets) as Arc<dyn SecretStore>,
        None,
    )
    .expect_err("must fail with KeyMissing");
    assert_eq!(err_missing, DbUnlockError::KeyMissing);
    assert_eq!(err_missing.reason_code(), "key_missing");
    assert_eq!(std::fs::read(&db_path).unwrap(), original_bytes);
    assert_eq!(secrets.get_secret(DB_ENCRYPTION_KEY_SECRET_KEY).unwrap(), None);

    // 2. KeyStoreUnavailable -> Err(KeyStoreUnavailable), DB byte-identical, NOT treated as NotFound.
    let failing_store = InMemoryDbKeyStore::new();
    failing_store.set_load_error(Some("user denied keychain access".to_string()));
    let err_unavail = open_or_migrate_encrypted_db(&db_path, &failing_store, None)
        .expect_err("must fail with KeyStoreUnavailable");
    assert_eq!(
        err_unavail,
        DbUnlockError::KeyStoreUnavailable("user denied keychain access".to_string())
    );
    assert_eq!(err_unavail.reason_code(), "key_store_unavailable");
    assert_eq!(std::fs::read(&db_path).unwrap(), original_bytes);
    assert!(failing_store.current_key().is_none());

    // 3. WrongKey -> Err(DbUnlockError::WrongKey), DB byte-identical.
    let wrong_key = DbKey::generate().unwrap();
    assert_ne!(wrong_key, original_key);
    let wrong_store = InMemoryDbKeyStore::with_key(wrong_key);
    let err_wrong = open_or_migrate_encrypted_db(&db_path, &wrong_store, None)
        .expect_err("must fail with WrongKey");
    assert_eq!(err_wrong, DbUnlockError::WrongKey);
    assert_eq!(err_wrong.reason_code(), "wrong_key");
    assert_eq!(std::fs::read(&db_path).unwrap(), original_bytes);

    // 4. Explicit reset while key store cannot write -> fails BEFORE deleting encrypted DB!
    let blocked_reset_store = InMemoryDbKeyStore::new();
    blocked_reset_store.set_store_error(Some("keychain locked".to_string()));
    let err_reset_blocked = reset_encrypted_database(&db_path, &blocked_reset_store)
        .expect_err("reset must fail before deleting DB when key store rejects writes");
    assert!(matches!(err_reset_blocked, DbUnlockError::KeyStoreUnavailable(_)));
    assert_eq!(std::fs::read(&db_path).unwrap(), original_bytes);

    // 5. Explicit recovery wipe with healthy secret store -> recreates fresh encrypted DB
    //    while keeping OAuth/IMAP credentials intact!
    let reset = reset_encrypted_database_with_secrets(
        &db_path,
        Arc::clone(&secrets) as Arc<dyn SecretStore>,
    )
    .expect("explicit recovery wipe should succeed");
    assert_eq!(reset.status, DbOpenStatus::FreshInstall);
    let new_key = reset.key.clone().expect("fresh key");
    assert_ne!(new_key, original_key);
    assert!(reset.db.list_accounts().unwrap().is_empty());
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);

    // Credentials untouched
    assert_eq!(
        secrets
            .get_secret("hearth.gmail.acc-gmail-1.tokens")
            .unwrap()
            .as_deref(),
        Some("oauth-token-keep-me")
    );
    assert_eq!(
        secrets
            .get_secret(&imap_password_secret_key("acc-imap-1"))
            .unwrap()
            .as_deref(),
        Some("imap-pw-keep-me")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn database_replace_connection_swaps_all_cloned_handles_atomically() {
    let dir = temp_dir("hearth-replace-conn");
    let db_path = dir.join("hearth.db");
    let key_store = InMemoryDbKeyStore::new();

    let placeholder = Database::open_in_memory().unwrap();
    let cloned_holder = placeholder.clone();
    assert!(cloned_holder.list_accounts().unwrap().is_empty());

    let opened = open_or_migrate_encrypted_db(&db_path, &key_store, None).unwrap();
    seed_full_representative_db(&opened.db);

    placeholder
        .replace_connection(opened.db)
        .expect("replace connection");

    // Both original and cloned handles now read from the live encrypted DB!
    assert_eq!(placeholder.list_accounts().unwrap().len(), 2);
    assert_eq!(cloned_holder.list_accounts().unwrap().len(), 2);

    let _ = std::fs::remove_dir_all(&dir);
}

/// Real child-process kill test: spawns a separate OS process migrating a 400-message plaintext
/// DB, waits until the child enters `sqlcipher_export` (`MidExport`), forcefully kills the child
/// process via OS `SIGKILL` / `TerminateProcess` (no destructors run), then relaunches migration
/// in the parent and verifies 0 data loss and full encryption!
#[test]
fn child_process_kill_mid_migration_recovers_with_zero_data_loss() {
    let dir = temp_dir("hearth-child-kill");
    let db_path = dir.join("hearth.db");

    // Populate plaintext DB with 400 synthetic messages so sqlcipher_export runs many VM steps.
    {
        let plain_db = Database::open_file(&db_path).expect("create plaintext db");
        seed_full_representative_db(&plain_db);
        let now_str = Utc::now().to_rfc3339();
        plain_db
            .with_connection(|conn| {
                let tx = conn.unchecked_transaction()?;
                for i in 0..400 {
                    tx.execute(
                        "INSERT INTO messages (
                            id, thread_id, account_id, provider_message_id,
                            from_json, to_json, cc_json, bcc_json,
                            subject, snippet, body_text, sent_at, is_unread, is_draft, has_attachments, created_at
                         ) VALUES (
                            ?1, 'thr-1', 'acc-gmail-1', ?2,
                            '{\"name\":\"Pat\",\"email\":\"pat@example.com\"}',
                            '[{\"name\":\"Alex\",\"email\":\"alex@example.com\"}]',
                            '[]', '[]',
                            ?3, 'child kill snippet', ?4, ?5, 1, 0, 0, ?5
                         )",
                        params![
                            format!("kill-msg-{i}"),
                            format!("p-kill-msg-{i}"),
                            format!("Kill Test Subject {i}"),
                            format!("ChildKillBodyNeedle-{i:04} synthetic payload text"),
                            now_str,
                        ],
                    )?;
                }
                tx.commit()?;
                Ok(())
            })
            .unwrap();
    }

    let exe = std::env::current_exe().expect("current test executable");
    let mut child = Command::new(exe)
        .args([
            "--exact",
            "child_process_kill_migration_helper",
            "--ignored",
            "--nocapture",
        ])
        .env("HEARTH_CHILD_KILL_DB_PATH", &db_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn child migration process");

    let stdout = child.stdout.take().expect("child stdout");
    let mut reader = BufReader::new(stdout);
    let mut reached_mid_export = false;
    let mut line = String::new();
    while reader.read_line(&mut line).unwrap_or(0) > 0 {
        if line.contains("MID_EXPORT_REACHED") {
            reached_mid_export = true;
            // Force-kill OS process immediately mid-export (SIGKILL / TerminateProcess).
            child.kill().expect("force kill child process");
            break;
        }
        line.clear();
    }

    let status = child.wait().expect("wait for killed child");
    assert!(
        reached_mid_export,
        "child process did not reach MID_EXPORT_REACHED before exiting (status: {status:?})"
    );
    assert!(
        !status.success(),
        "killed child process must not exit cleanly"
    );

    // Original plaintext DB must still be intact, and partial staging file left on disk.
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Plaintext);
    assert!(staging_path(&db_path).exists());
    let staging_len = std::fs::metadata(staging_path(&db_path))
        .expect("staging metadata")
        .len();
    assert!(
        staging_len > 0,
        "mid-export kill must occur after SQLCipher has started writing encrypted pages to staging"
    );

    // Relaunch migration cleanly -> must recover from partial staging with ZERO data loss!
    let key_store = InMemoryDbKeyStore::new();
    let recovered = open_or_migrate_encrypted_db(&db_path, &key_store, None)
        .expect("relaunch migration after SIGKILL must succeed");
    assert_eq!(recovered.status, DbOpenStatus::MigratedToEncrypted);
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);
    assert!(!staging_path(&db_path).exists());

    let msg_count: i64 = recovered
        .db
        .with_connection(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM messages WHERE id LIKE 'kill-msg-%'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(msg_count, 400, "all 400 messages must survive mid-export SIGKILL");

    drop(recovered);

    let hits = scan_dir_for_needles(&dir, &[b"ChildKillBodyNeedle-0000", b"ChildKillBodyNeedle-0399"]);
    assert!(hits.is_empty(), "plaintext leaked after SIGKILL recovery: {hits:?}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[ignore]
fn child_process_kill_migration_helper() {
    let Ok(db_path_str) = std::env::var("HEARTH_CHILD_KILL_DB_PATH") else {
        return;
    };
    let db_path = PathBuf::from(db_path_str);
    let key_store = InMemoryDbKeyStore::new();

    let hook = |pt: MigrationFaultPoint| -> std::result::Result<(), String> {
        if pt == MigrationFaultPoint::MidExport {
            use std::io::Write;
            println!("MID_EXPORT_REACHED");
            let _ = std::io::stdout().flush();
            // Park until parent forcefully kills this OS process (SIGKILL / TerminateProcess).
            std::thread::sleep(std::time::Duration::from_secs(30));
            return Err("timeout waiting for parent kill".to_string());
        }
        Ok(())
    };

    let _ = open_or_migrate_encrypted_db_with_fault_hook(&db_path, &key_store, None, Some(&hook));
}

#[test]
fn secret_store_db_key_store_never_treats_corrupt_entry_as_not_found() {
    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret(DB_ENCRYPTION_KEY_SECRET_KEY, "corrupted-non-hex-key")
        .unwrap();

    let key_store = SecretStoreDbKeyStore::new(Arc::clone(&secrets) as Arc<dyn SecretStore>);
    match key_store.load_key() {
        KeyLookup::StoreError(msg) => {
            assert!(!msg.contains("corrupted-non-hex-key"));
        }
        other => panic!("expected StoreError for malformed key, got {other:?}"),
    }
}

#[test]
fn fresh_install_with_unavailable_key_store_never_creates_plaintext_db() {
    let dir = temp_dir("hearth-fresh-locked");
    let db_path = dir.join("hearth.db");

    let key_store = InMemoryDbKeyStore::new();
    key_store.set_load_error(Some("keychain locked".to_string()));

    let err = open_or_migrate_encrypted_db(&db_path, &key_store, None)
        .expect_err("fresh install with locked keychain must fail");
    assert_eq!(
        err,
        DbUnlockError::KeyStoreUnavailable("keychain locked".to_string())
    );
    assert!(
        !db_path.exists(),
        "must never create an unencrypted DB file when key store is unavailable"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn corrupt_staging_with_persisted_key_reexports_cleanly_using_existing_key() {
    let dir = temp_dir("hearth-corrupt-staging-resume");
    let db_path = dir.join("hearth.db");

    let expected_counts: BTreeMap<String, i64>;
    {
        let plain = Database::open_file(&db_path).unwrap();
        seed_full_representative_db(&plain);
        expected_counts = collect_all_table_counts(&plain);
    }

    // Pre-populate a valid key in key store AND a corrupted staging file on disk.
    let existing_key = DbKey::generate().unwrap();
    let key_store = InMemoryDbKeyStore::with_key(existing_key.clone());
    std::fs::write(staging_path(&db_path), vec![0xdeu8; 8192]).unwrap();

    let opened = open_or_migrate_encrypted_db(&db_path, &key_store, None)
        .expect("relaunch must discard corrupt staging and re-export cleanly");
    assert_eq!(opened.status, DbOpenStatus::MigratedToEncrypted);
    assert_eq!(opened.key.as_ref(), Some(&existing_key));
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Encrypted);
    assert!(!staging_path(&db_path).exists());
    assert_eq!(collect_all_table_counts(&opened.db), expected_counts);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn readback_mismatch_prevents_swap_and_leaves_plaintext_intact() {
    struct LyingKeyStore {
        wrong_readback: DbKey,
    }
    impl DbKeyStore for LyingKeyStore {
        fn load_key(&self) -> KeyLookup {
            // Always returns a different key than whatever was stored, simulating broken read-back.
            KeyLookup::Found(self.wrong_readback.clone())
        }
        fn store_key(&self, _key: &DbKey) -> std::result::Result<(), String> {
            Ok(())
        }
        fn delete_key(&self) -> std::result::Result<(), String> {
            Ok(())
        }
    }

    struct DroppingKeyStore;
    impl DbKeyStore for DroppingKeyStore {
        fn load_key(&self) -> KeyLookup {
            KeyLookup::NotFound
        }
        fn store_key(&self, _key: &DbKey) -> std::result::Result<(), String> {
            Ok(())
        }
        fn delete_key(&self) -> std::result::Result<(), String> {
            Ok(())
        }
    }

    let dir = temp_dir("hearth-readback-mismatch");
    let db_path = dir.join("hearth.db");
    {
        let plain = Database::open_file(&db_path).unwrap();
        seed_full_representative_db(&plain);
    }

    // 1. Key store silently drops writes (load_key returns NotFound on read-back) ->
    //    must NOT swap DB, cleans staging, falls back to intact plaintext DB.
    let res = open_or_migrate_encrypted_db(&db_path, &DroppingKeyStore, None)
        .expect("must fall back safely to plaintext when read-back returns NotFound");
    assert!(matches!(res.status, DbOpenStatus::PlaintextFallback { .. }));
    assert_eq!(inspect_db_file(&db_path).unwrap(), DbFileState::Plaintext);
    assert!(!staging_path(&db_path).exists());
    assert_eq!(res.db.list_accounts().unwrap().len(), 2);
    drop(res);

    // 2. Fresh install with lying key store -> fails before creating DB!
    let fresh_path = dir.join("fresh.db");
    let lying = LyingKeyStore {
        wrong_readback: DbKey::generate().unwrap(),
    };
    let err = reset_encrypted_database(&fresh_path, &lying)
        .expect_err("read-back mismatch must fail before creating DB");
    assert!(matches!(err, DbUnlockError::KeyStoreUnavailable(_)));
    assert!(!fresh_path.exists());

    let _ = std::fs::remove_dir_all(&dir);
}
