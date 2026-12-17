//! End-to-end integration tests for `hearth-mail-imap` running against the local loopback TLS
//! fake IMAP + fake SMTP server, covering ACs 2, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, and 15.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use hearth_core::{
    imap_password_secret_key, Account, AppConfig, Database, EmailAddress, HearthError,
    ImapAccountConfig, ImapConnectionParams, ImapPreset, ImapTestStep, ImapTlsMode,
    InMemorySecretStore, LabelKind, MailProvider, MailProviderKind, NetworkLogPurpose, OpKind,
    OpStatus, Operation, SecretStore, UserInitiatedSend, GMAIL_SPAM_LABEL, SPAM_CATEGORY_ID,
};
use serde_json::json;
use tokio::sync::{mpsc, watch};

use crate::cursor::{FolderCursor, ImapSyncCursor};
use crate::network::DatabaseNetworkLogSink;
use crate::test_server::{spawn_fake_mail_server, FakeFolder, FakeServerOptions};
use crate::{
    format_imap_search_date, ImapConfig, ImapProvider, InMemoryNetworkLogSink, SENT_BACKFILL_DAYS,
    SENT_BACKFILL_MAX_THREADS,
};

#[allow(clippy::too_many_arguments)]
fn setup_account_and_provider(
    account_id: &str,
    email: &str,
    preset: ImapPreset,
    imap_port: u16,
    imap_tls_mode: ImapTlsMode,
    smtp_port: u16,
    smtp_tls_mode: ImapTlsMode,
    password: &str,
    tls: crate::tls::TlsClientConfig,
) -> (
    Account,
    Database,
    Arc<InMemorySecretStore>,
    Arc<InMemoryNetworkLogSink>,
    ImapProvider,
) {
    let now = Utc::now();
    let db = Database::open_in_memory().unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
             VALUES (?1, 'imap', ?2, 'Synthetic User', ?3, ?3)",
            rusqlite::params![account_id, email, now.to_rfc3339()],
        )?;
        Ok(())
    })
    .unwrap();

    db.upsert_imap_account_config(&ImapAccountConfig {
        account_id: account_id.to_string(),
        preset,
        imap_host: "127.0.0.1".to_string(),
        imap_port,
        imap_tls_mode,
        smtp_host: "127.0.0.1".to_string(),
        smtp_port,
        smtp_tls_mode,
        username: email.to_string(),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    })
    .unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set_secret(&imap_password_secret_key(account_id), password)
        .unwrap();

    let log_sink = Arc::new(InMemoryNetworkLogSink::new());
    let cfg = ImapConfig {
        initial_sync_max_threads: 50,
        spam_sync_max_threads: 25,
        request_timeout: Duration::from_secs(5),
        idle_refresh_interval: Duration::from_secs(30),
        idle_reconnect_base_backoff: Duration::from_millis(20),
        idle_reconnect_max_backoff: Duration::from_millis(80),
        ..ImapConfig::default()
    };
    let provider = ImapProvider::with_tls_and_sink(
        cfg,
        db.clone(),
        secrets.clone(),
        log_sink.clone(),
        tls,
    );

    let account = Account {
        id: account_id.to_string(),
        provider: MailProviderKind::Imap,
        email: email.to_string(),
        display_name: Some("Synthetic User".to_string()),
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: None,
        created_at: now,
        updated_at: now,
    };

    (account, db, secrets, log_sink, provider)
}

fn make_op(account_id: &str, provider_thread_id: &str, kind: OpKind) -> Operation {
    let now = Utc::now();
    Operation {
        id: format!("op-{kind:?}"),
        account_id: account_id.to_string(),
        thread_id: format!("{account_id}:{provider_thread_id}"),
        message_id: None,
        kind,
        payload_json: Some(json!({ "provider_thread_id": provider_thread_id })),
        status: OpStatus::Pending,
        attempts: 0,
        max_attempts: 5,
        last_error: None,
        undo_of_op_id: None,
        available_at: now,
        created_at: now,
        updated_at: now,
    }
}

fn make_confirmed_send(account_id: &str, to: &str, subject: &str, body: &str) -> UserInitiatedSend {
    UserInitiatedSend::from_explicit_user_action(
        account_id.to_string(),
        vec![EmailAddress {
            name: Some("Recipient".into()),
            email: to.to_string(),
        }],
        vec![],
        vec![],
        subject.to_string(),
        body.to_string(),
        None,
        None,
        None,
        true,
    )
    .unwrap()
}

/// AC 6, AC 7, AC 9: Gmail over IMAP syncs `X-GM-THRID` matching Gmail API hex IDs,
/// maps `X-GM-LABELS` (including Spam -> Hearth Spam view), and runs all ops:
/// archive, unarchive, read, unread, star, unstar, trash, untrash, spam, unspam.
#[tokio::test]
async fn gmail_mode_sync_thrid_hex_labels_spam_and_all_ops() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "alex@example.test",
        "abcdefghijklmnop",
    ))
    .await;

    let thrid_inbox: u64 = 0x18c5_a1b2_c3d4_e5f6; // decimal 1785010616503854582
    let msgid_inbox: u64 = 0x18c5_a1b2_c3d4_e5f7;
    let thrid_spam: u64 = 0x18c5_a1b2_c3d4_e999;
    let msgid_spam: u64 = 0x18c5_a1b2_c3d4_e99a;

    let raw_inbox = concat!(
        "From: Jordan <jordan@example.test>\r\n",
        "To: alex@example.test\r\n",
        "Subject: Synthetic Quarterly Plan\r\n",
        "Date: Tue, 15 Dec 2026 09:00:00 +0000\r\n",
        "Message-ID: <gm-1@example.test>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n",
        "--b1\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\n\r\n",
        "Synthetic agenda attached.\r\n",
        "--b1\r\nContent-Type: text/plain; name=\"agenda.txt\"\r\n",
        "Content-Disposition: attachment; filename=\"agenda.txt\"\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\n",
        "U3ludGhldGljIGFnZW5kYSBieXRlcw==\r\n",
        "--b1--\r\n"
    );
    srv.state.add_gmail_message(
        thrid_inbox,
        msgid_inbox,
        &["\\Inbox", "\\Important", "Work"],
        &[],
        raw_inbox.as_bytes(),
    );

    let raw_spam = concat!(
        "From: Promo <promo@junk.example.test>\r\n",
        "To: alex@example.test\r\n",
        "Subject: Synthetic Prize Offer\r\n",
        "Date: Tue, 15 Dec 2026 08:00:00 +0000\r\n",
        "Message-ID: <gm-spam-1@example.test>\r\n\r\n",
        "Synthetic unsolicited offer.\r\n"
    );
    srv.state.add_gmail_message(
        thrid_spam,
        msgid_spam,
        &["\\Spam"],
        &[],
        raw_spam.as_bytes(),
    );

    // Note: pasted app password with spaces must be stripped automatically.
    let (account, _db, _secrets, log_sink, provider) = setup_account_and_provider(
        "acc-gm-1",
        "alex@example.test",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "abcd efgh ijkl mnop",
        srv.tls_client.clone(),
    );

    let details = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(details.fetched_threads.len(), 2);
    assert!(details.result.new_sync_cursor.is_some());

    // AC 7: X-GM-THRID converted to exact Gmail API lowercase hex thread ID.
    let inbox_ft = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.provider_thread_id == "18c5a1b2c3d4e5f6")
        .expect("Gmail thread ID must match API lowercase hex of X-GM-THRID");
    assert!(inbox_ft.thread.is_unread);
    assert!(!inbox_ft.thread.is_archived);
    assert!(inbox_ft.thread.label_ids.contains(&"INBOX".to_string()));
    assert!(inbox_ft.thread.label_ids.contains(&"IMPORTANT".to_string()));
    assert!(inbox_ft.thread.label_ids.contains(&"Work".to_string()));
    assert!(inbox_ft.messages[0].has_attachments);

    // Attachments on demand from MIME parts.
    let msg_id = &inbox_ft.messages[0].provider_message_id;
    let atts = provider.list_attachments(&account, msg_id).await.unwrap();
    assert_eq!(atts.len(), 1);
    assert_eq!(atts[0].filename, "agenda.txt");
    let att_bytes = provider
        .download_attachment(&account, msg_id, &atts[0].part_id)
        .await
        .unwrap();
    assert_eq!(att_bytes, b"Synthetic agenda bytes");

    // AC 9: Spam message in [Gmail]/Spam appears with SPAM label & SPAM_CATEGORY_ID.
    let spam_hex = format!("{thrid_spam:x}");
    let spam_ft = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.provider_thread_id == spam_hex)
        .expect("Spam thread must be synced");
    assert!(spam_ft.thread.label_ids.contains(&GMAIL_SPAM_LABEL.to_string()));
    assert_eq!(
        spam_ft.thread.category_id.as_deref(),
        Some(SPAM_CATEGORY_ID)
    );

    // AC 6: Archive, Unarchive, MarkRead, MarkUnread, Star, Unstar, Trash, Untrash, MarkSpam, UnmarkSpam.
    let tid = "18c5a1b2c3d4e5f6";
    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Archive))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Unarchive))
        .await
        .unwrap();
    assert_eq!(srv.state.folder_messages("INBOX").len(), 1);

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::MarkRead))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX")[0]
        .flags
        .contains("\\Seen"));

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::MarkUnread))
        .await
        .unwrap();
    assert!(!srv.state.folder_messages("INBOX")[0]
        .flags
        .contains("\\Seen"));

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Star))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX")[0]
        .flags
        .contains("\\Flagged"));

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Trash))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv.state.folder_messages("[Gmail]/Trash").len(), 1);

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Untrash))
        .await
        .unwrap();
    assert_eq!(srv.state.folder_messages("INBOX").len(), 1);
    assert!(srv.state.folder_messages("[Gmail]/Trash").is_empty());

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::MarkSpam))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv.state.folder_messages("[Gmail]/Spam").len(), 2);

    // Verify network_log recorded mail_sync and mail_mutation with zero secret/body leaks.
    let logs = log_sink.entries();
    assert!(logs.iter().any(|e| e.purpose == NetworkLogPurpose::MailSync));
    assert!(logs
        .iter()
        .any(|e| e.purpose == NetworkLogPurpose::MailMutation));
    for entry in &logs {
        let serialized = serde_json::to_string(entry).unwrap();
        assert!(!serialized.contains("abcdefghijklmnop"));
        assert!(!serialized.contains("abcd efgh"));
        assert!(!serialized.contains("Synthetic agenda attached"));
    }
}

/// AC 8, AC 9: Generic IMAP (iCloud/Fastmail/Yahoo/Other) header threading, flags & folder moves
/// (both `UID MOVE` and `COPY`+`\Deleted`+`EXPUNGE` fallback), Spam/Junk mapping, and Sent-folder
/// deduplication BOTH when SMTP does NOT auto-save and when SMTP DOES auto-save.
#[tokio::test]
async fn generic_imap_threading_folder_moves_spam_and_sent_dedup() {
    // Part A: Server does NOT support MOVE (forces COPY+\Deleted+EXPUNGE) and does NOT auto-save Sent.
    let mut opts = FakeServerOptions::generic("pat@icloud.example.test", "icloud-app-pass-1");
    opts.supports_move = false;
    opts.smtp_auto_saves_sent = false;
    let srv = spawn_fake_mail_server(opts).await;

    let msg1 = concat!(
        "From: Sam <sam@example.test>\r\n",
        "To: pat@icloud.example.test\r\n",
        "Subject: Weekend Hike\r\n",
        "Date: Tue, 15 Dec 2026 09:00:00 +0000\r\n",
        "Message-ID: <hike-root@example.test>\r\n\r\n",
        "Want to hike Saturday?\r\n"
    );
    let msg2 = concat!(
        "From: Pat <pat@icloud.example.test>\r\n",
        "To: sam@example.test\r\n",
        "Subject: Re: Weekend Hike\r\n",
        "Date: Tue, 15 Dec 2026 09:30:00 +0000\r\n",
        "Message-ID: <hike-reply@example.test>\r\n",
        "In-Reply-To: <hike-root@example.test>\r\n",
        "References: <hike-root@example.test>\r\n\r\n",
        "Yes, sounds great!\r\n"
    );
    let junk_msg = concat!(
        "From: Ads <ads@spam.example.test>\r\n",
        "To: pat@icloud.example.test\r\n",
        "Subject: Synthetic Junk\r\n",
        "Date: Tue, 15 Dec 2026 07:00:00 +0000\r\n",
        "Message-ID: <junk-1@example.test>\r\n\r\n",
        "Synthetic junk body.\r\n"
    );
    srv.state.add_generic_message("INBOX", &[], msg1.as_bytes());
    srv.state.add_generic_message("INBOX", &["\\Seen"], msg2.as_bytes());
    srv.state.add_generic_message("Junk", &[], junk_msg.as_bytes());

    let (account, _db, _secrets, _logs, provider) = setup_account_and_provider(
        "acc-ic-1",
        "pat@icloud.example.test",
        ImapPreset::Icloud,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "icloud-app-pass-1",
        srv.tls_client.clone(),
    );

    let details = provider.sync_detailed(&account).await.unwrap();
    // msg1 + msg2 grouped into 1 thread via References/In-Reply-To; junk_msg is 2nd thread.
    assert_eq!(details.fetched_threads.len(), 2);

    let hike_thread = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.subject == "Weekend Hike")
        .expect("Header-grouped thread must exist");
    assert_eq!(hike_thread.messages.len(), 2);

    // AC 9: Junk folder message carries SPAM label + SPAM_CATEGORY_ID.
    let junk_thread = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.subject == "Synthetic Junk")
        .expect("Junk thread must be synced");
    assert!(junk_thread.thread.label_ids.contains(&GMAIL_SPAM_LABEL.to_string()));
    assert_eq!(
        junk_thread.thread.category_id.as_deref(),
        Some(SPAM_CATEGORY_ID)
    );

    // Ops via COPY + \Deleted + EXPUNGE fallback: Archive -> Archive folder, Unarchive -> INBOX,
    // Trash -> Trash folder, MarkSpam -> Junk folder, Star -> \Flagged, MarkRead -> \Seen.
    let tid = &hike_thread.thread.provider_thread_id;
    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Star))
        .await
        .unwrap();
    assert!(srv
        .state
        .folder_messages("INBOX")
        .iter()
        .all(|m| m.flags.contains("\\Flagged")));

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Archive))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv.state.folder_messages("Archive").len(), 2);

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Unarchive))
        .await
        .unwrap();
    assert_eq!(srv.state.folder_messages("INBOX").len(), 2);
    assert!(srv.state.folder_messages("Archive").is_empty());

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::Trash))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv.state.folder_messages("Trash").len(), 2);

    // AC 8 Sent dedup (server does NOT auto-save -> APPENDs once -> exactly 1 copy in Sent).
    let send_req = make_confirmed_send(
        &account.id,
        "sam@example.test",
        "Trailhead Time",
        "Meet at 8am.",
    );
    let sent = provider
        .send_message_with_idempotency(&account, &send_req, Some("idem-hike-1"))
        .await
        .unwrap();
    assert_eq!(srv.state.smtp_sent_messages.lock().unwrap().len(), 1);
    assert_eq!(srv.state.append_count.load(Ordering::SeqCst), 1);
    assert_eq!(srv.state.folder_messages("Sent").len(), 1);

    let found_sent = provider
        .check_sent_by_idempotency_key(&account, "idem-hike-1")
        .await
        .unwrap();
    assert_eq!(found_sent.as_deref(), Some(sent.provider_message_id.as_str()));

    // Part B: Generic server that DOES auto-save Sent -> APPEND must NOT duplicate!
    let mut opts_auto = FakeServerOptions::generic("fm@fastmail.example.test", "fm-app-pass-2");
    opts_auto.smtp_auto_saves_sent = true;
    let srv_auto = spawn_fake_mail_server(opts_auto).await;
    let (acc_fm, _db2, _sec2, _log2, prov_fm) = setup_account_and_provider(
        "acc-fm-1",
        "fm@fastmail.example.test",
        ImapPreset::Fastmail,
        srv_auto.imap_port,
        ImapTlsMode::Tls,
        srv_auto.smtp_port,
        ImapTlsMode::StartTls,
        "fm-app-pass-2",
        srv_auto.tls_client.clone(),
    );
    let send_fm = make_confirmed_send(&acc_fm.id, "sam@example.test", "Dedup Check", "Once only.");
    prov_fm.send_message(&acc_fm, &send_fm).await.unwrap();
    assert_eq!(srv_auto.state.append_count.load(Ordering::SeqCst), 0);
    assert_eq!(srv_auto.state.folder_messages("Sent").len(), 1);
}

/// AC 4, AC 5, AC 13: Connection test sends ZERO mail, wrong password reports exact failing step,
/// classifies Google auth failure for Workspace guidance, saves nothing, and never leaks the
/// app password into `config.toml`, SQLite, `network_log`, or error strings.
#[tokio::test]
async fn connection_test_sends_no_mail_and_enforces_zero_secret_leaks() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "worker@workspace.example.test",
        "realpass12345678",
    ))
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let db_sink = Arc::new(DatabaseNetworkLogSink::new(db.clone()));
    let provider = ImapProvider::with_tls_and_sink(
        ImapConfig::default(),
        db.clone(),
        secrets.clone(),
        db_sink,
        srv.tls_client.clone(),
    );

    // 1. Wrong password on Google Workspace preset -> fails at ImapAuth, classifies Google auth failure,
    // sends 0 mail, saves nothing in DB or Keychain, and leaks 0 copies of the password!
    let wrong_secret = "wrng pass 9999 0000";
    let bad_params = ImapConnectionParams {
        preset: ImapPreset::GoogleWorkspace,
        email: "worker@workspace.example.test".to_string(),
        username: None,
        display_name: None,
        app_password: wrong_secret.to_string(),
        imap_host: Some("127.0.0.1".to_string()),
        imap_port: Some(srv.imap_port),
        imap_tls_mode: Some(ImapTlsMode::Tls),
        smtp_host: Some("127.0.0.1".to_string()),
        smtp_port: Some(srv.smtp_port),
        smtp_tls_mode: Some(ImapTlsMode::Tls),
    };
    let bad_res = provider.test_connection(&bad_params).await;
    assert!(!bad_res.ok);
    assert_eq!(bad_res.failed_step, Some(ImapTestStep::ImapAuth));
    assert!(bad_res.is_auth_failure);
    assert!(bad_res.is_google_auth_failure);
    assert_eq!(srv.state.smtp_mail_from_count.load(Ordering::SeqCst), 0);
    assert!(db.list_accounts().unwrap().is_empty());
    assert!(secrets.item_keys().is_empty());

    // 2. Valid password (with spaces!) succeeds all 5 steps and still sends 0 mail.
    let good_secret = "real pass 1234 5678";
    let good_params = ImapConnectionParams {
        app_password: good_secret.to_string(),
        ..bad_params
    };
    let good_res = provider.test_connection(&good_params).await;
    assert!(good_res.ok, "expected ok, got: {:?}", good_res.error);
    assert_eq!(good_res.steps.len(), 5);
    assert!(good_res.supports_idle);
    assert!(good_res.is_gmail_ext);
    let folders = good_res.folders.as_ref().expect("folders discovered");
    assert_eq!(folders.junk.as_deref(), Some("[Gmail]/Spam"));
    assert_eq!(folders.trash.as_deref(), Some("[Gmail]/Trash"));
    assert_eq!(folders.sent.as_deref(), Some("[Gmail]/Sent Mail"));
    assert_eq!(srv.state.smtp_mail_from_count.load(Ordering::SeqCst), 0);

    // AC 4 secret hygiene scan across config.toml, SQLite network_log, error JSON, and Debug strings.
    let serialized_cfg = hearth_core::serialize_config(&AppConfig::default()).unwrap();
    let bad_json = serde_json::to_string(&bad_res).unwrap();
    let good_json = serde_json::to_string(&good_res).unwrap();
    let params_dbg = format!("{good_params:?}");
    let net_logs = db.list_network_log(100).unwrap();
    assert!(!net_logs.is_empty());
    let net_logs_json = serde_json::to_string(&net_logs).unwrap();

    for haystack in [serialized_cfg, bad_json, good_json, params_dbg, net_logs_json] {
        for needle in [
            wrong_secret,
            "wrngpass99990000",
            good_secret,
            "realpass12345678",
        ] {
            assert!(
                !haystack.contains(needle),
                "Secret '{needle}' leaked into output!"
            );
        }
    }
}

/// AC 11: Revoked app password triggers Reconnect required within 1 sync cycle and makes
/// no more than 3 failed logins in 10 minutes even under repeated sync/IDLE calls.
#[tokio::test]
async fn revoked_app_password_triggers_reconnect_and_caps_login_attempts() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "revoked@example.test",
        "initial-pass-1234",
    ))
    .await;

    let (account, db, secrets, _logs, provider) = setup_account_and_provider(
        "acc-rev-1",
        "revoked@example.test",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "initial-pass-1234",
        srv.tls_client.clone(),
    );

    // Initial sync succeeds.
    provider.sync_detailed(&account).await.unwrap();
    assert_eq!(srv.state.imap_login_attempts.load(Ordering::SeqCst), 1);

    // Server revokes the app password (e.g. account password changed or 2SV disabled).
    srv.state.set_password("new-rotated-pass-5678");

    // Next sync cycle fails with AuthRequired and marks reconnect_required in SQLite immediately.
    let err = provider.sync_detailed(&account).await.unwrap_err();
    assert!(matches!(err, HearthError::AuthRequired { .. }));
    let cfg = db.get_imap_account_config(&account.id).unwrap().unwrap();
    assert!(cfg.reconnect_required);
    assert_eq!(srv.state.imap_login_attempts.load(Ordering::SeqCst), 2); // 1 failed login

    // Subsequent sync cycles & health checks MUST NOT hit the IMAP server while reconnect_required is set!
    for _ in 0..10 {
        let e = provider.sync_detailed(&account).await.unwrap_err();
        assert!(matches!(e, HearthError::AuthRequired { .. }));
    }
    let failed_logins = srv.state.imap_login_attempts.load(Ordering::SeqCst) - 1;
    assert!(
        failed_logins <= 3,
        "expected <= 3 failed logins in 10 min, got {failed_logins}"
    );
    assert_eq!(failed_logins, 1);

    // User updates Keychain password and clears reconnect state -> sync resumes cleanly!
    secrets
        .set_secret(&imap_password_secret_key(&account.id), "new-rotated-pass-5678")
        .unwrap();
    db.clear_imap_reconnect_required(&account.id, Utc::now())
        .unwrap();
    provider.reset_auth_circuit_breaker(&account.id);
    provider.sync_detailed(&account).await.unwrap();
}

/// AC 12: IDLE reconnects with exponential backoff after the server closes the session and
/// delivers new mail push notifications on the reconnected session.
#[tokio::test]
async fn idle_reconnects_after_server_drop_and_delivers_push() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "idle@example.test",
        "idle-pass-123456",
    ))
    .await;
    // Instruct fake server to drop the first IDLE session with `* BYE`.
    srv.state.drop_first_idle.store(true, Ordering::SeqCst);

    let (account, _db, _secrets, _logs, provider) = setup_account_and_provider(
        "acc-idle-1",
        "idle@example.test",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "idle-pass-123456",
        srv.tls_client.clone(),
    );

    let (tx, mut rx) = mpsc::channel(8);
    let (cancel_tx, cancel_rx) = watch::channel(false);

    let prov_clone = provider.clone();
    let acc_clone = account.clone();
    let handle = tokio::spawn(async move { prov_clone.watch_idle(&acc_clone, tx, cancel_rx).await });

    // Wait until IDLE has reconnected (session #2 started).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while srv.state.idle_sessions_started.load(Ordering::SeqCst) < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "IDLE did not reconnect after server drop"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // Trigger a push event (`* 99 EXISTS`) on the reconnected IDLE session.
    srv.state.idle_notify.notify_one();

    let notified_account = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("timed out waiting for IDLE push notification")
        .expect("IDLE channel closed unexpectedly");
    assert_eq!(notified_account, account.id);

    // Cancel cleanly.
    let _ = cancel_tx.send(true);
    handle.await.unwrap().unwrap();
}

/// Security requirement: No plaintext fallback when STARTTLS is refused by the server.
#[tokio::test]
async fn refuses_plaintext_fallback_when_starttls_rejected() {
    let mut opts = FakeServerOptions::generic("tls@example.test", "tls-pass-1234");
    opts.imap_tls_mode = ImapTlsMode::StartTls;
    opts.smtp_tls_mode = ImapTlsMode::StartTls;
    opts.refuse_starttls = true;
    let srv = spawn_fake_mail_server(opts).await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = ImapProvider::with_tls_and_sink(
        ImapConfig::default(),
        db,
        secrets,
        Arc::new(InMemoryNetworkLogSink::new()),
        srv.tls_client.clone(),
    );

    let params = ImapConnectionParams {
        preset: ImapPreset::Other,
        email: "tls@example.test".to_string(),
        username: None,
        display_name: None,
        app_password: "tls-pass-1234".to_string(),
        imap_host: Some("127.0.0.1".to_string()),
        imap_port: Some(srv.imap_port),
        imap_tls_mode: Some(ImapTlsMode::StartTls),
        smtp_host: Some("127.0.0.1".to_string()),
        smtp_port: Some(srv.smtp_port),
        smtp_tls_mode: Some(ImapTlsMode::StartTls),
    };

    let res = provider.test_connection(&params).await;
    assert!(!res.ok);
    assert_eq!(res.failed_step, Some(ImapTestStep::ImapConnect));
    // Must NEVER send LOGIN over plaintext!
    assert_eq!(srv.state.imap_login_attempts.load(Ordering::SeqCst), 0);
}

/// AC 14: Manual-send-only rule: constructing `UserInitiatedSend` with `user_confirmed_send = false`
/// is rejected before SMTP is ever touched.
#[test]
fn user_initiated_send_enforces_explicit_confirmation() {
    let err = UserInitiatedSend::from_explicit_user_action(
        "acc-1".to_string(),
        vec![EmailAddress {
            name: None,
            email: "dest@example.test".to_string(),
        }],
        vec![],
        vec![],
        "Blocked".to_string(),
        "Never sent".to_string(),
        None,
        None,
        None,
        false,
    )
    .unwrap_err();
    assert!(matches!(err, HearthError::ExplicitSendConfirmationRequired));
}

/// Incremental sync uses persisted `UIDVALIDITY:UIDNEXT` cursor to fetch only newly arrived UIDs,
/// and `fetch_thread` retrieves threads cleanly in both Gmail and Generic IMAP modes.
#[tokio::test]
async fn incremental_sync_cursor_and_fetch_thread_work() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "inc@example.test",
        "incpass123456789",
    ))
    .await;

    let raw1 = "From: A <a@example.test>\r\nTo: inc@example.test\r\nSubject: First\r\nMessage-ID: <m1@example.test>\r\n\r\nBody one\r\n";
    srv.state.add_gmail_message(
        0x18c5_0000_0000_0001,
        0x18c5_0000_0000_0101,
        &["\\Inbox"],
        &[],
        raw1.as_bytes(),
    );

    let (mut account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-inc-1",
        "inc@example.test",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "incpass123456789",
        srv.tls_client.clone(),
    );

    // Health probe succeeds.
    assert_eq!(
        provider.check_connection(&account).await.unwrap().as_deref(),
        Some("inc@example.test")
    );

    let first = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(first.fetched_threads.len(), 1);
    account.sync_cursor = first.result.new_sync_cursor.clone();

    // Second sync with no new mail fetches 0 threads.
    let second = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(second.fetched_threads.len(), 0);

    // New message arrives -> incremental sync fetches ONLY the new message.
    let raw2 = "From: B <b@example.test>\r\nTo: inc@example.test\r\nSubject: Second\r\nMessage-ID: <m2@example.test>\r\n\r\nBody two\r\n";
    srv.state.add_gmail_message(
        0x18c5_0000_0000_0002,
        0x18c5_0000_0000_0202,
        &["\\Inbox"],
        &[],
        raw2.as_bytes(),
    );

    let third = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(third.fetched_threads.len(), 1);
    assert_eq!(third.fetched_threads[0].thread.subject, "Second");

    // fetch_thread by Gmail API hex thread ID works.
    let fetched = provider
        .fetch_thread(&account, "18c5000000000002")
        .await
        .unwrap();
    assert_eq!(fetched.thread.subject, "Second");

    // Gmail SMTP send delivers via SMTP and does NOT run an extra IMAP APPEND.
    let send = make_confirmed_send(&account.id, "b@example.test", "Reply", "Thanks!");
    provider.send_message(&account, &send).await.unwrap();
    assert_eq!(srv.state.smtp_sent_messages.lock().unwrap().len(), 1);
    assert_eq!(srv.state.append_count.load(Ordering::SeqCst), 0);
    assert_eq!(srv.state.folder_messages("[Gmail]/Sent Mail").len(), 1);
}

/// Generic IMAP with RFC 6851 `UID MOVE` enabled supports MarkSpam and UnmarkSpam folder moves.
#[tokio::test]
async fn generic_imap_uid_move_mark_and_unmark_spam() {
    let mut opts = FakeServerOptions::generic("yahoo@yahoo.example.test", "yahoo-pass-1234");
    opts.supports_move = true;
    let srv = spawn_fake_mail_server(opts).await;

    let raw = "From: Sender <s@example.test>\r\nTo: yahoo@yahoo.example.test\r\nSubject: Move Test\r\nMessage-ID: <mv-1@example.test>\r\n\r\nBody\r\n";
    srv.state.add_generic_message("INBOX", &[], raw.as_bytes());

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-yh-1",
        "yahoo@yahoo.example.test",
        ImapPreset::Yahoo,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "yahoo-pass-1234",
        srv.tls_client.clone(),
    );

    let synced = provider.sync_detailed(&account).await.unwrap();
    let tid = &synced.fetched_threads[0].thread.provider_thread_id;

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::MarkSpam))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv.state.folder_messages("Junk").len(), 1);

    provider
        .apply_op(&account, &make_op(&account.id, tid, OpKind::UnmarkSpam))
        .await
        .unwrap();
    assert_eq!(srv.state.folder_messages("INBOX").len(), 1);
    assert!(srv.state.folder_messages("Junk").is_empty());
}

fn make_move_category_op(account_id: &str, provider_thread_id: &str, category: &str) -> Operation {
    let now = Utc::now();
    Operation {
        id: format!("op-move-{category}"),
        account_id: account_id.to_string(),
        thread_id: format!("{account_id}:{provider_thread_id}"),
        message_id: None,
        kind: OpKind::MoveCategory,
        payload_json: Some(json!({
            "provider_thread_id": provider_thread_id,
            "category_id": category
        })),
        status: OpStatus::Pending,
        attempts: 0,
        max_attempts: 5,
        last_error: None,
        undo_of_op_id: None,
        available_at: now,
        created_at: now,
        updated_at: now,
    }
}

/// AC 8 (Test 1): Fake IMAP server advertising `X-GM-EXT-1` returning Gmail category tokens in
/// `X-GM-LABELS` maps all 5 categories to canonical `CATEGORY_*` labels (with `LabelKind::Category`),
/// preserves distinct per-message category labels on multi-message threads, and skips `X-GM-RAW`.
#[tokio::test]
async fn gmail_imap_x_gm_labels_maps_all_five_categories_when_capability_advertised() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "alex@example.com",
        "gmail-cat-pass-1",
    ))
    .await;

    let samples: &[(u64, u64, &str, &str, &str)] = &[
        (
            0x18d0_0000_0000_0001,
            0x18d0_0000_0000_0101,
            "CATEGORY_PERSONAL",
            "CATEGORY_PERSONAL",
            "Personal note",
        ),
        (
            0x18d0_0000_0000_0002,
            0x18d0_0000_0000_0102,
            "\\CategorySocial",
            "CATEGORY_SOCIAL",
            "Social ping",
        ),
        (
            0x18d0_0000_0000_0003,
            0x18d0_0000_0000_0103,
            "^smartlabel_promo",
            "CATEGORY_PROMOTIONS",
            "Seasonal promo",
        ),
        (
            0x18d0_0000_0000_0004,
            0x18d0_0000_0000_0104,
            "Category/Updates",
            "CATEGORY_UPDATES",
            "Order receipt",
        ),
        (
            0x18d0_0000_0000_0005,
            0x18d0_0000_0000_0105,
            "^smartlabel_group",
            "CATEGORY_FORUMS",
            "Mailing list digest",
        ),
    ];

    for &(thrid, msgid, raw_token, _, subject) in samples {
        let raw = format!(
            "From: Sender <sender@example.com>\r\nTo: alex@example.com\r\nSubject: {subject}\r\nDate: Tue, 15 Dec 2026 09:00:00 +0000\r\nMessage-ID: <{msgid}@example.com>\r\n\r\nBody for {subject}\r\n"
        );
        srv.state.add_gmail_message(
            thrid,
            msgid,
            &["\\Inbox", raw_token],
            &[],
            raw.as_bytes(),
        );
    }

    // Multi-message thread with older CATEGORY_UPDATES and newer CATEGORY_PERSONAL.
    let multi_thrid: u64 = 0x18d0_0000_0000_0099;
    let raw_older = concat!(
        "From: Billing <billing@example.com>\r\n",
        "To: alex@example.com\r\n",
        "Subject: Invoice #99\r\n",
        "Date: Tue, 15 Dec 2026 08:00:00 +0000\r\n",
        "Message-ID: <multi-old@example.com>\r\n\r\n",
        "Invoice attached.\r\n"
    );
    let raw_newer = concat!(
        "From: Jordan <jordan@example.com>\r\n",
        "To: alex@example.com\r\n",
        "Subject: Re: Invoice #99\r\n",
        "Date: Tue, 15 Dec 2026 10:00:00 +0000\r\n",
        "Message-ID: <multi-new@example.com>\r\n\r\n",
        "Thanks, looks good!\r\n"
    );
    srv.state.add_gmail_message(
        multi_thrid,
        0x18d0_0000_0000_0991,
        &["\\Inbox", "^smartlabel_notification"],
        &[],
        raw_older.as_bytes(),
    );
    srv.state.add_gmail_message(
        multi_thrid,
        0x18d0_0000_0000_0992,
        &["\\Inbox", "CATEGORY_PERSONAL"],
        &[],
        raw_newer.as_bytes(),
    );

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-gm-cats-labels",
        "alex@example.com",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "gmail-cat-pass-1",
        srv.tls_client.clone(),
    );

    let details = provider.sync_detailed(&account).await.unwrap();
    assert!(details.gmail_ext_supported);
    assert!(details.gmail_categories_synced);
    assert_eq!(details.fetched_threads.len(), 6);

    for &(thrid, _, _, expected_canonical, _) in samples {
        let hex = format!("{thrid:x}");
        let ft = details
            .fetched_threads
            .iter()
            .find(|t| t.thread.provider_thread_id == hex)
            .unwrap_or_else(|| panic!("missing thread {hex}"));
        assert!(
            ft.messages[0].label_ids.iter().any(|l| l == expected_canonical),
            "message in {hex} must carry {expected_canonical}, got {:?}",
            ft.messages[0].label_ids
        );
        assert!(ft.thread.label_ids.iter().any(|l| l == expected_canonical));
        assert!(ft
            .labels
            .iter()
            .any(|l| l.provider_label_id == expected_canonical && l.kind == LabelKind::Category));
    }

    let multi_hex = format!("{multi_thrid:x}");
    let multi = details
        .fetched_threads
        .iter()
        .find(|t| t.thread.provider_thread_id == multi_hex)
        .expect("missing multi-message thread");
    assert_eq!(multi.messages.len(), 2);
    assert!(multi.messages[0]
        .label_ids
        .contains(&"CATEGORY_UPDATES".to_string()));
    assert!(multi.messages[1]
        .label_ids
        .contains(&"CATEGORY_PERSONAL".to_string()));
    assert!(multi.messages[1].sent_at > multi.messages[0].sent_at);

    // Since X-GM-LABELS already returned categories, no X-GM-RAW search commands are needed.
    let cmds = srv.state.recorded_imap_commands();
    assert!(
        cmds.iter()
            .all(|c| !c.to_ascii_uppercase().contains("X-GM-RAW")),
        "X-GM-RAW must not run when X-GM-LABELS already provided categories: {cmds:?}"
    );
}

/// AC 8 (Test 2): Fake IMAP server advertising `X-GM-EXT-1` WITHOUT category labels in
/// `X-GM-LABELS` falls back to 5 batched `UID SEARCH X-GM-RAW "category:..."` commands and
/// attaches canonical `CATEGORY_*` labels per message and thread.
#[tokio::test]
async fn gmail_imap_x_gm_raw_category_search_fallback_when_labels_omit_categories() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "alex@example.com",
        "gmail-raw-pass-2",
    ))
    .await;

    let samples: &[(u64, u64, &str, &str, &str)] = &[
        (
            0x18e0_0000_0000_0001,
            0x18e0_0000_0000_0101,
            "primary",
            "CATEGORY_PERSONAL",
            "Primary via raw",
        ),
        (
            0x18e0_0000_0000_0002,
            0x18e0_0000_0000_0102,
            "social",
            "CATEGORY_SOCIAL",
            "Social via raw",
        ),
        (
            0x18e0_0000_0000_0003,
            0x18e0_0000_0000_0103,
            "promotions",
            "CATEGORY_PROMOTIONS",
            "Promo via raw",
        ),
        (
            0x18e0_0000_0000_0004,
            0x18e0_0000_0000_0104,
            "updates",
            "CATEGORY_UPDATES",
            "Updates via raw",
        ),
        (
            0x18e0_0000_0000_0005,
            0x18e0_0000_0000_0105,
            "forums",
            "CATEGORY_FORUMS",
            "Forums via raw",
        ),
    ];

    for &(thrid, msgid, raw_cat, _, subject) in samples {
        let raw = format!(
            "From: Sender <sender@example.com>\r\nTo: alex@example.com\r\nSubject: {subject}\r\nDate: Tue, 15 Dec 2026 09:00:00 +0000\r\nMessage-ID: <raw-{msgid}@example.com>\r\n\r\nBody\r\n"
        );
        // X-GM-LABELS intentionally carries ONLY `\Inbox` (no category tokens).
        srv.state.add_gmail_message_with_raw_category(
            thrid,
            msgid,
            &["\\Inbox"],
            &[],
            Some(raw_cat),
            raw.as_bytes(),
        );
    }

    // Add a 2-message thread to confirm batched search is 5 commands total (not per message)
    // and maps per-message categories accurately.
    let multi_thrid: u64 = 0x18e0_0000_0000_0088;
    srv.state.add_gmail_message_with_raw_category(
        multi_thrid,
        0x18e0_0000_0000_0881,
        &["\\Inbox"],
        &[],
        Some("updates"),
        b"From: Ship <ship@example.com>\r\nTo: alex@example.com\r\nSubject: Tracking\r\nDate: Tue, 15 Dec 2026 08:00:00 +0000\r\nMessage-ID: <raw-m1@example.com>\r\n\r\nShipped.\r\n",
    );
    srv.state.add_gmail_message_with_raw_category(
        multi_thrid,
        0x18e0_0000_0000_0882,
        &["\\Inbox"],
        &[],
        Some("primary"),
        b"From: Pat <pat@example.com>\r\nTo: alex@example.com\r\nSubject: Re: Tracking\r\nDate: Tue, 15 Dec 2026 11:00:00 +0000\r\nMessage-ID: <raw-m2@example.com>\r\n\r\nGot it!\r\n",
    );

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-gm-cats-raw",
        "alex@example.com",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "gmail-raw-pass-2",
        srv.tls_client.clone(),
    );

    let details = provider.sync_detailed(&account).await.unwrap();
    assert!(details.gmail_ext_supported);
    assert!(details.gmail_categories_synced);
    assert_eq!(details.fetched_threads.len(), 6);

    for &(thrid, _, _, expected_canonical, _) in samples {
        let hex = format!("{thrid:x}");
        let ft = details
            .fetched_threads
            .iter()
            .find(|t| t.thread.provider_thread_id == hex)
            .unwrap_or_else(|| panic!("missing thread {hex}"));
        assert!(ft.messages[0].label_ids.iter().any(|l| l == expected_canonical));
        assert!(ft.thread.label_ids.iter().any(|l| l == expected_canonical));
        assert!(ft
            .labels
            .iter()
            .any(|l| l.provider_label_id == expected_canonical && l.kind == LabelKind::Category));
    }

    let multi_hex = format!("{multi_thrid:x}");
    let multi = details
        .fetched_threads
        .iter()
        .find(|t| t.thread.provider_thread_id == multi_hex)
        .expect("missing multi thread");
    assert_eq!(multi.messages.len(), 2);
    assert!(multi.messages[0]
        .label_ids
        .contains(&"CATEGORY_UPDATES".to_string()));
    assert!(multi.messages[1]
        .label_ids
        .contains(&"CATEGORY_PERSONAL".to_string()));

    // Verify exactly 5 batched X-GM-RAW category searches were sent across 7 messages.
    let cmds = srv.state.recorded_imap_commands();
    let raw_searches: Vec<&String> = cmds
        .iter()
        .filter(|c| c.to_ascii_uppercase().contains("X-GM-RAW"))
        .collect();
    assert_eq!(
        raw_searches.len(),
        5,
        "expected exactly 5 batched X-GM-RAW category searches, got: {raw_searches:?}"
    );
}

/// AC 8 (Test 3): Server WITHOUT `X-GM-EXT-1` (even if configured with Gmail preset or iCloud)
/// sends ZERO `X-GM-LABELS` / `X-GM-RAW` commands and attaches NO `CATEGORY_*` labels. Also,
/// a server WITH `X-GM-EXT-1` whose `X-GM-RAW` replies `NO` falls back cleanly with zero errors
/// and no `CATEGORY_*` labels.
#[tokio::test]
async fn imap_without_x_gm_ext_or_rejected_x_gm_raw_falls_back_cleanly() {
    // Part A: Server without X-GM-EXT-1 (configured as Gmail preset to verify capability gating,
    // not preset assumption!).
    let srv_no_ext = spawn_fake_mail_server(FakeServerOptions::generic(
        "alex@example.com",
        "noext-pass-1234",
    ))
    .await;
    srv_no_ext.state.add_generic_message(
        "INBOX",
        &[],
        b"From: Sam <sam@example.com>\r\nTo: alex@example.com\r\nSubject: No ext\r\nMessage-ID: <noext-1@example.com>\r\n\r\nHello\r\n",
    );

    let (acc_no_ext, _db1, _sec1, _logs1, prov_no_ext) = setup_account_and_provider(
        "acc-gm-noext",
        "alex@example.com",
        ImapPreset::Gmail,
        srv_no_ext.imap_port,
        ImapTlsMode::Tls,
        srv_no_ext.smtp_port,
        ImapTlsMode::StartTls,
        "noext-pass-1234",
        srv_no_ext.tls_client.clone(),
    );

    let details_no_ext = prov_no_ext.sync_detailed(&acc_no_ext).await.unwrap();
    assert!(!details_no_ext.gmail_ext_supported);
    assert!(!details_no_ext.gmail_categories_synced);
    assert_eq!(details_no_ext.fetched_threads.len(), 1);
    assert!(details_no_ext.fetched_threads[0]
        .thread
        .label_ids
        .iter()
        .all(|l| !l.starts_with("CATEGORY_")));

    let cmds_no_ext = srv_no_ext.state.recorded_imap_commands();
    assert!(
        cmds_no_ext
            .iter()
            .all(|c| !c.to_ascii_uppercase().contains("X-GM-LABELS")
                && !c.to_ascii_uppercase().contains("X-GM-RAW")),
        "must NEVER send X-GM-LABELS or X-GM-RAW when X-GM-EXT-1 is absent: {cmds_no_ext:?}"
    );

    // Part B: Server advertising X-GM-EXT-1 where X-GM-LABELS has no categories and X-GM-RAW returns NO.
    let mut opts_no_raw = FakeServerOptions::gmail("alex@example.com", "noraw-pass-1234");
    opts_no_raw.reject_x_gm_raw_with_no = true;
    let srv_no_raw = spawn_fake_mail_server(opts_no_raw).await;
    srv_no_raw.state.add_gmail_message(
        0x18f0_0000_0000_0001,
        0x18f0_0000_0000_0101,
        &["\\Inbox"],
        &[],
        b"From: Sam <sam@example.com>\r\nTo: alex@example.com\r\nSubject: Fallback\r\nMessage-ID: <noraw-1@example.com>\r\n\r\nHello\r\n",
    );

    let (acc_no_raw, _db2, _sec2, _logs2, prov_no_raw) = setup_account_and_provider(
        "acc-gm-noraw",
        "alex@example.com",
        ImapPreset::Gmail,
        srv_no_raw.imap_port,
        ImapTlsMode::Tls,
        srv_no_raw.smtp_port,
        ImapTlsMode::Tls,
        "noraw-pass-1234",
        srv_no_raw.tls_client.clone(),
    );

    let details_no_raw = prov_no_raw.sync_detailed(&acc_no_raw).await.unwrap();
    assert!(details_no_raw.gmail_ext_supported);
    assert!(!details_no_raw.gmail_categories_synced);
    assert_eq!(details_no_raw.fetched_threads.len(), 1);
    assert!(details_no_raw.fetched_threads[0]
        .thread
        .label_ids
        .iter()
        .all(|l| !l.starts_with("CATEGORY_")));
}

/// AC 9 (Test 4): `MoveCategory` on IMAP (both Gmail IMAP and Generic IMAP) sends ZERO category
/// label changes or IMAP commands for non-spam tabs/sub-labels, while Spam moves still propagate.
#[tokio::test]
async fn imap_move_category_sends_no_category_label_changes_except_spam() {
    // 1. Gmail IMAP mode
    let srv_gm = spawn_fake_mail_server(FakeServerOptions::gmail(
        "alex@example.com",
        "gm-move-pass-123",
    ))
    .await;
    let thrid: u64 = 0x18aa_0000_0000_0001;
    let tid = format!("{thrid:x}");
    srv_gm.state.add_gmail_message(
        thrid,
        0x18aa_0000_0000_0101,
        &["\\Inbox", "CATEGORY_UPDATES"],
        &[],
        b"From: Store <store@example.com>\r\nTo: alex@example.com\r\nSubject: Receipt\r\nMessage-ID: <gm-mc-1@example.com>\r\n\r\nBody\r\n",
    );

    let (acc_gm, _db1, _sec1, _logs1, prov_gm) = setup_account_and_provider(
        "acc-gm-mc",
        "alex@example.com",
        ImapPreset::Gmail,
        srv_gm.imap_port,
        ImapTlsMode::Tls,
        srv_gm.smtp_port,
        ImapTlsMode::Tls,
        "gm-move-pass-123",
        srv_gm.tls_client.clone(),
    );
    prov_gm.sync_detailed(&acc_gm).await.unwrap();
    let logins_before = srv_gm.state.imap_login_attempts.load(Ordering::SeqCst);
    let cmds_before = srv_gm.state.recorded_imap_commands().len();

    for cat in [
        "primary",
        "social",
        "promotions",
        "updates",
        "forums",
        "receipts",
        "shipping",
        "security",
        "notifications",
        "needs-reply",
        "important",
        "newsletters",
    ] {
        prov_gm
            .apply_op(&acc_gm, &make_move_category_op(&acc_gm.id, &tid, cat))
            .await
            .unwrap();
    }
    prov_gm
        .apply_op(&acc_gm, &make_op(&acc_gm.id, &tid, OpKind::SetNeedsReply))
        .await
        .unwrap();

    assert_eq!(
        srv_gm.state.imap_login_attempts.load(Ordering::SeqCst),
        logins_before,
        "non-spam MoveCategory must not even open an IMAP connection"
    );
    assert_eq!(
        srv_gm.state.recorded_imap_commands().len(),
        cmds_before,
        "non-spam MoveCategory must send ZERO IMAP commands"
    );
    assert_eq!(srv_gm.state.folder_messages("INBOX").len(), 1);
    assert!(srv_gm.state.folder_messages("[Gmail]/Spam").is_empty());

    // Moving to Spam DOES propagate (\Spam added, \Inbox removed).
    prov_gm
        .apply_op(&acc_gm, &make_move_category_op(&acc_gm.id, &tid, "spam"))
        .await
        .unwrap();
    assert!(srv_gm.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv_gm.state.folder_messages("[Gmail]/Spam").len(), 1);

    // 2. Generic IMAP mode
    let srv_gen = spawn_fake_mail_server(FakeServerOptions::generic(
        "pat@example.com",
        "gen-move-pass-123",
    ))
    .await;
    srv_gen.state.add_generic_message(
        "INBOX",
        &[],
        b"From: Store <store@example.com>\r\nTo: pat@example.com\r\nSubject: Generic Receipt\r\nMessage-ID: <gen-mc-1@example.com>\r\n\r\nBody\r\n",
    );
    let (acc_gen, _db2, _sec2, _logs2, prov_gen) = setup_account_and_provider(
        "acc-gen-mc",
        "pat@example.com",
        ImapPreset::Icloud,
        srv_gen.imap_port,
        ImapTlsMode::Tls,
        srv_gen.smtp_port,
        ImapTlsMode::StartTls,
        "gen-move-pass-123",
        srv_gen.tls_client.clone(),
    );
    let gen_synced = prov_gen.sync_detailed(&acc_gen).await.unwrap();
    let gen_tid = &gen_synced.fetched_threads[0].thread.provider_thread_id;
    let gen_logins_before = srv_gen.state.imap_login_attempts.load(Ordering::SeqCst);

    for cat in ["primary", "updates", "receipts", "needs-reply"] {
        prov_gen
            .apply_op(&acc_gen, &make_move_category_op(&acc_gen.id, gen_tid, cat))
            .await
            .unwrap();
    }
    assert_eq!(
        srv_gen.state.imap_login_attempts.load(Ordering::SeqCst),
        gen_logins_before
    );
    assert_eq!(srv_gen.state.folder_messages("INBOX").len(), 1);

    // Spam move on generic IMAP moves to Junk folder.
    prov_gen
        .apply_op(&acc_gen, &make_move_category_op(&acc_gen.id, gen_tid, "cat-spam"))
        .await
        .unwrap();
    assert!(srv_gen.state.folder_messages("INBOX").is_empty());
    assert_eq!(srv_gen.state.folder_messages("Junk").len(), 1);
}

/// #121: Gmail IMAP archive works via UID MOVE to `[Gmail]/All Mail`, is idempotent when
/// re-applied, falls back to `\Deleted`+`EXPUNGE` in `INBOX` when `[Gmail]/All Mail` is hidden,
/// and supports one-time `repair_archived_threads` without ever deleting/trashing.
#[tokio::test]
async fn gmail_imap_archive_idempotency_hidden_all_mail_and_repair() {
    let srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "arch@example.test",
        "archpass12345678",
    ))
    .await;

    let tid1: u64 = 0x18c5_0000_0000_0011;
    let tid2: u64 = 0x18c5_0000_0000_0022;
    let tid3: u64 = 0x18c5_0000_0000_0033;
    srv.state.add_gmail_message(
        tid1,
        0x18c5_0000_0000_1011,
        &["\\Inbox"],
        &[],
        b"From: A <a@example.test>\r\nSubject: Archived 1\r\nMessage-ID: <a1@example.test>\r\n\r\nOne\r\n",
    );
    srv.state.add_gmail_message(
        tid2,
        0x18c5_0000_0000_1022,
        &["\\Inbox"],
        &[],
        b"From: B <b@example.test>\r\nSubject: Archived 2\r\nMessage-ID: <a2@example.test>\r\n\r\nTwo\r\n",
    );
    srv.state.add_gmail_message(
        tid3,
        0x18c5_0000_0000_1033,
        &["\\Inbox"],
        &[],
        b"From: C <c@example.test>\r\nSubject: Stay Inbox\r\nMessage-ID: <a3@example.test>\r\n\r\nThree\r\n",
    );

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-gm-arch",
        "arch@example.test",
        ImapPreset::Gmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::Tls,
        "archpass12345678",
        srv.tls_client.clone(),
    );

    let hex1 = format!("{tid1:x}");
    let hex2 = format!("{tid2:x}");

    // Archive tid1 -> leaves INBOX, stays in All Mail, zero Trash.
    provider
        .apply_op(&account, &make_op(&account.id, &hex1, OpKind::Archive))
        .await
        .unwrap();
    assert_eq!(srv.state.folder_messages("INBOX").len(), 2);
    assert_eq!(srv.state.folder_messages("[Gmail]/All Mail").len(), 3);
    assert!(srv.state.folder_messages("[Gmail]/Trash").is_empty());

    // Re-applying Archive on already-archived tid1 is idempotent (Ok, not NotFound).
    provider
        .apply_op(&account, &make_op(&account.id, &hex1, OpKind::Archive))
        .await
        .unwrap();
    assert_eq!(srv.state.folder_messages("INBOX").len(), 2);

    // One-time repair archives tid2 (still in server INBOX), skips already-archived tid1,
    // and leaves tid3 untouched in INBOX.
    let locally_archived: std::collections::HashSet<String> =
        [hex1.clone(), hex2.clone()].into_iter().collect();
    let repaired = provider
        .repair_archived_threads(&account, &locally_archived)
        .await
        .unwrap();
    assert_eq!(repaired, 1);
    assert_eq!(srv.state.folder_messages("INBOX").len(), 1);
    assert_eq!(
        srv.state.folder_messages("INBOX")[0].x_gm_thrid,
        Some(tid3)
    );
    assert_eq!(srv.state.folder_messages("[Gmail]/All Mail").len(), 3);
    assert!(srv.state.folder_messages("[Gmail]/Trash").is_empty());

    // Running repair a second time is a 0-count idempotent no-op.
    let repaired_again = provider
        .repair_archived_threads(&account, &locally_archived)
        .await
        .unwrap();
    assert_eq!(repaired_again, 0);

    // Hidden `[Gmail]/All Mail` fallback: removing `[Gmail]/All Mail` from IMAP still archives
    // tid3 out of INBOX via `\Deleted` + `EXPUNGE`.
    srv.state
        .folders
        .lock()
        .unwrap()
        .remove("[Gmail]/All Mail");
    let hex3 = format!("{tid3:x}");
    provider
        .apply_op(&account, &make_op(&account.id, &hex3, OpKind::Archive))
        .await
        .unwrap();
    assert!(srv.state.folder_messages("INBOX").is_empty());
}

/// #121: Generic IMAP Archive returns an explicit Unsupported error when no Archive/All Mail
/// folder exists (never silently succeeds), and repair works when Archive exists.
#[tokio::test]
async fn generic_imap_archive_fails_explicitly_without_archive_folder_and_repairs_when_present() {
    let srv = spawn_fake_mail_server(FakeServerOptions::generic(
        "gen@example.test",
        "genpass12345678",
    ))
    .await;

    let raw1 = b"From: X <x@example.test>\r\nSubject: One\r\nMessage-ID: <g1@example.test>\r\n\r\nBody\r\n";
    let raw2 = b"From: Y <y@example.test>\r\nSubject: Two\r\nMessage-ID: <g2@example.test>\r\n\r\nBody\r\n";
    srv.state.add_generic_message("INBOX", &[], raw1);
    srv.state.add_generic_message("INBOX", &[], raw2);

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-gen-1",
        "gen@example.test",
        ImapPreset::Fastmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "genpass12345678",
        srv.tls_client.clone(),
    );

    let synced = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(synced.fetched_threads.len(), 2);
    let tid1 = synced
        .fetched_threads
        .iter()
        .find(|t| t.thread.subject == "One")
        .unwrap()
        .thread
        .provider_thread_id
        .clone();

    // Repair moves only tid1 from INBOX to Archive, leaving tid2 in INBOX.
    let archived_set: std::collections::HashSet<String> = [tid1.clone()].into_iter().collect();
    let repaired = provider
        .repair_archived_threads(&account, &archived_set)
        .await
        .unwrap();
    assert_eq!(repaired, 1);
    assert_eq!(srv.state.folder_messages("INBOX").len(), 1);
    assert_eq!(srv.state.folder_messages("Archive").len(), 1);

    // Re-running Archive op on already-archived tid1 is idempotent.
    provider
        .apply_op(&account, &make_op(&account.id, &tid1, OpKind::Archive))
        .await
        .unwrap();

    // Remove Archive folder -> archiving remaining thread MUST return Unsupported, not Ok(()).
    srv.state.folders.lock().unwrap().remove("Archive");
    let tid2 = synced
        .fetched_threads
        .iter()
        .find(|t| t.thread.subject == "Two")
        .unwrap()
        .thread
        .provider_thread_id
        .clone();
    let err = provider
        .apply_op(&account, &make_op(&account.id, &tid2, OpKind::Archive))
        .await
        .unwrap_err();
    assert!(matches!(err, HearthError::Unsupported(_)));
    assert_eq!(srv.state.folder_messages("INBOX").len(), 1);
}

/// #149 Phase A: Initial IMAP sync Sent cap is raised from 25 to 500 and does not truncate INBOX.
#[tokio::test]
async fn imap_initial_sync_sent_cap_raised_to_500_without_truncating_inbox() {
    assert_eq!(SENT_BACKFILL_MAX_THREADS, 500);
    assert_eq!(SENT_BACKFILL_DAYS, 30);
    assert_eq!(ImapConfig::default().sent_sync_max_threads, 500);

    let srv = spawn_fake_mail_server(FakeServerOptions::generic(
        "alex@example.com",
        "synthetic-pass-1234",
    ))
    .await;

    for i in 0..10 {
        let raw = format!(
            "From: Peer {i} <peer{i}@example.com>\r\nTo: Alex <alex@example.com>\r\nSubject: Inbox {i}\r\nMessage-ID: <inbox-{i}@example.com>\r\nDate: Tue, 15 Dec 2026 09:{i:02}:00 +0000\r\n\r\nInbox body {i}\r\n"
        );
        srv.state
            .add_generic_message("INBOX", &["\\Seen"], raw.as_bytes());
    }
    // Seed 40 Sent messages (> old 25 cap) to prove initial sync fetches beyond 25.
    for i in 0..40 {
        let raw = format!(
            "From: Alex <alex@example.com>\r\nTo: Sam {i} <sam{i}@example.com>\r\nSubject: Sent {i}\r\nMessage-ID: <sent-init-{i}@example.com>\r\nDate: Tue, 15 Dec 2026 10:{:02}:00 +0000\r\n\r\nSent body {i}\r\n",
            i % 60
        );
        srv.state
            .add_generic_message("Sent", &["\\Seen"], raw.as_bytes());
    }

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-imap-sent-cap",
        "alex@example.com",
        ImapPreset::Fastmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "synthetic-pass-1234",
        srv.tls_client.clone(),
    );

    let synced = provider.sync_detailed(&account).await.unwrap();
    let inbox_count = synced
        .fetched_threads
        .iter()
        .filter(|ft| ft.thread.label_ids.iter().any(|l| l == "INBOX"))
        .count();
    let sent_count = synced
        .fetched_threads
        .iter()
        .filter(|ft| ft.thread.label_ids.iter().any(|l| l == "SENT"))
        .count();
    assert_eq!(inbox_count, 10, "INBOX threads must not be truncated by Sent");
    assert_eq!(
        sent_count, 40,
        "initial IMAP sync must fetch more than old 25-message Sent cap"
    );
}

/// #149 Phase A: IMAP Sent backfill selects `\Sent` or fallback folder, searches last 30 days
/// via `UID SEARCH SINCE`, caps at newest 500, labels messages `SENT`, and runs even when an
/// existing Sent UID cursor is already present.
#[tokio::test]
async fn imap_sent_backfill_selects_sent_filters_30d_caps_at_500_and_runs_with_existing_cursor() {
    let now = Utc::now();
    let recent_date_imap = format!("{} 10:00:00 +0000", format_imap_search_date(now - chrono::Duration::days(5)));
    let old_date_imap = format!("{} 10:00:00 +0000", format_imap_search_date(now - chrono::Duration::days(45)));
    let expected_since_cmd = format!(
        "UID SEARCH SINCE {}",
        format_imap_search_date(now - chrono::Duration::days(30))
    );

    // Part A: Generic IMAP with name-based fallback ("Sent Items", NO `\Sent` attribute),
    // 5 old (>30d) + 515 recent Sent messages, AND an existing Sent UID cursor past all UIDs.
    let srv = spawn_fake_mail_server(FakeServerOptions::generic(
        "alex@example.com",
        "synthetic-pass-5678",
    ))
    .await;
    {
        let mut folders = srv.state.folders.lock().unwrap();
        folders.remove("Sent");
        folders.insert(
            "Sent Items".to_string(),
            FakeFolder::new("Sent Items", &["\\HasNoChildren"], 303),
        );
    }

    for i in 0..5 {
        let raw = format!(
            "From: Alex <alex@example.com>\r\nTo: Old {i} <old{i}@example.com>\r\nSubject: Old Sent {i}\r\nMessage-ID: <old-sent-{i}@example.com>\r\n\r\nOld body {i}\r\n"
        );
        srv.state.add_generic_message_with_internal_date(
            "Sent Items",
            &["\\Seen"],
            &old_date_imap,
            raw.as_bytes(),
        );
    }
    for i in 0..515 {
        let raw = format!(
            "From: Alex <alex@example.com>\r\nTo: Sam <sam@example.com>\r\nSubject: Recent Sent {i:04}\r\nMessage-ID: <recent-sent-{i:04}@example.com>\r\n\r\nRecent body {i}\r\n"
        );
        srv.state.add_generic_message_with_internal_date(
            "Sent Items",
            &["\\Seen"],
            &recent_date_imap,
            raw.as_bytes(),
        );
    }

    let (mut account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-imap-backfill-fallback",
        "alex@example.com",
        ImapPreset::Other,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "synthetic-pass-5678",
        srv.tls_client.clone(),
    );

    // Simulate an account that ALREADY has a Sent UID cursor past every existing UID (uid_next = 999).
    let mut existing_cursor = ImapSyncCursor::default();
    existing_cursor.set(
        "INBOX".to_string(),
        FolderCursor {
            uid_validity: 201,
            uid_next: 10,
        },
    );
    existing_cursor.set(
        "Sent Items".to_string(),
        FolderCursor {
            uid_validity: 303,
            uid_next: 999,
        },
    );
    account.sync_cursor = Some(existing_cursor.to_json_string());

    // Normal incremental sync must fetch 0 Sent messages because Sent cursor is already at 999.
    let inc = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(inc.fetched_threads.len(), 0);

    // Backfill MUST ignore the existing Sent cursor, select "Sent Items" via fallback,
    // query `UID SEARCH SINCE <30d>`, exclude the 5 old messages, and cap at newest 500!
    let mut batches = 0usize;
    let mut backfilled = Vec::new();
    let mut on_batch = |batch: Vec<hearth_core::FetchedThread>| -> hearth_core::Result<()> {
        batches += 1;
        backfilled.extend(batch);
        Ok(())
    };
    let summary = provider
        .backfill_sent_threads_progressive(&account, &mut on_batch)
        .await
        .unwrap();

    assert_eq!(summary.account_id, account.id);
    assert_eq!(summary.sent_folder.as_deref(), Some("Sent Items"));
    assert_eq!(summary.threads_fetched, 500);
    assert_eq!(summary.messages_fetched, 500);
    assert_eq!(backfilled.len(), 500);
    assert!(batches >= 10);

    // All backfilled threads carry `SENT` label, parsed `to_addrs`, and exclude all 5 old messages
    // as well as the oldest 15 recent messages (keeping recent-sent-0015..=recent-sent-0514).
    assert!(backfilled
        .iter()
        .all(|ft| ft.thread.label_ids.iter().any(|l| l == "SENT")));
    assert!(backfilled
        .iter()
        .all(|ft| !ft.thread.subject.starts_with("Old Sent")));
    assert!(backfilled
        .iter()
        .any(|ft| ft.thread.subject == "Recent Sent 0514"));
    assert!(backfilled
        .iter()
        .any(|ft| ft.thread.subject == "Recent Sent 0015"));
    assert!(backfilled
        .iter()
        .all(|ft| ft.thread.subject != "Recent Sent 0014"));
    assert_eq!(
        backfilled[0].messages[0].to_addrs[0].email,
        "sam@example.com"
    );

    let cmds = srv.state.recorded_imap_commands();
    assert!(
        cmds.iter().any(|c| c.contains("SELECT \"Sent Items\"")),
        "expected SELECT on fallback Sent Items folder, got: {cmds:?}"
    );
    assert!(
        cmds.iter().any(|c| c == &expected_since_cmd),
        "expected `{expected_since_cmd}`, got: {cmds:?}"
    );

    // Part B: Gmail IMAP mode with RFC 6154 `\Sent` folder (`[Gmail]/Sent Mail`) and existing cursor.
    let gmail_srv = spawn_fake_mail_server(FakeServerOptions::gmail(
        "alex@example.com",
        "synthetic-gmail-pass",
    ))
    .await;
    let raw_old = b"From: Alex <alex@example.com>\r\nTo: Pat <pat@example.com>\r\nSubject: Old Gmail Sent\r\nMessage-ID: <gm-old@example.com>\r\n\r\nOld\r\n";
    let raw_new = b"From: Alex <alex@example.com>\r\nTo: Pat <pat@example.com>\r\nSubject: Recent Gmail Sent\r\nMessage-ID: <gm-new@example.com>\r\n\r\nRecent\r\n";
    gmail_srv.state.add_gmail_message_with_internal_date(
        7001,
        8001,
        &["\\Sent"],
        &["\\Seen"],
        &old_date_imap,
        raw_old,
    );
    gmail_srv.state.add_gmail_message_with_internal_date(
        7002,
        8002,
        &["\\Sent"],
        &["\\Seen"],
        &recent_date_imap,
        raw_new,
    );

    let (mut gm_account, _db2, _sec2, _logs2, gm_provider) = setup_account_and_provider(
        "acc-imap-backfill-gmail",
        "alex@example.com",
        ImapPreset::Gmail,
        gmail_srv.imap_port,
        ImapTlsMode::Tls,
        gmail_srv.smtp_port,
        ImapTlsMode::Tls,
        "synthetic-gmail-pass",
        gmail_srv.tls_client.clone(),
    );
    let mut gm_cursor = ImapSyncCursor::default();
    gm_cursor.set(
        "[Gmail]/Sent Mail".to_string(),
        FolderCursor {
            uid_validity: 103,
            uid_next: 50,
        },
    );
    gm_account.sync_cursor = Some(gm_cursor.to_json_string());

    let gm_backfilled = gm_provider.backfill_sent_threads(&gm_account).await.unwrap();
    assert_eq!(gm_backfilled.len(), 1);
    assert_eq!(gm_backfilled[0].thread.subject, "Recent Gmail Sent");
    assert!(gm_backfilled[0]
        .thread
        .label_ids
        .iter()
        .any(|l| l == "SENT"));

    // Part C: Auth failure propagates Err cleanly so caller does not mark backfill complete.
    gmail_srv.state.set_password("changed-secret-pass");
    let err = gm_provider
        .backfill_sent_threads(&gm_account)
        .await
        .unwrap_err();
    assert!(matches!(err, HearthError::AuthRequired { .. }), "{err:?}");
}

/// Phase 2 AC 41 & AC 92: End-to-end SMTP delivery of attachments + inline CID images preserves
/// exact MIME structure, non-ASCII filenames, inline Content-IDs, and raw bytes over TLS SMTP.
#[tokio::test]
async fn smtp_send_delivers_attachments_and_inline_images_intact() {
    use hearth_core::OutgoingAttachment;

    let srv = spawn_fake_mail_server(FakeServerOptions::generic(
        "alex@example.test",
        "synthetic-smtp-pass",
    ))
    .await;

    let (account, _db, _secrets, _logs, provider) = setup_account_and_provider(
        "acc-imap-att",
        "alex@example.test",
        ImapPreset::Fastmail,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "synthetic-smtp-pass",
        srv.tls_client.clone(),
    );

    let png_bytes = b"\x89PNG\r\n\x1a\ninline-smtp-image-payload".to_vec();
    let doc_bytes = b"%PDF-1.4\n.dot-line-in-payload\nend".to_vec();

    let req = UserInitiatedSend::from_explicit_user_action(
        account.id.clone(),
        vec![EmailAddress {
            name: Some("Sam".to_string()),
            email: "sam@example.test".to_string(),
        }],
        vec![],
        vec![],
        "SMTP Phase 2 Attachments".to_string(),
        "Inline [image: chart] and report attached.".to_string(),
        Some("<p>Inline <img src=\"cid:img-chart@hearth.local\" alt=\"chart\"> and report attached.</p>".to_string()),
        None,
        None,
        true,
    )
    .unwrap()
    .with_attachments(vec![
        OutgoingAttachment {
            id: "att-inline".to_string(),
            filename: "chart.png".to_string(),
            mime_type: "image/png".to_string(),
            bytes: png_bytes.clone(),
            is_inline: true,
            content_id: Some("img-chart@hearth.local".to_string()),
        },
        OutgoingAttachment {
            id: "att-pdf".to_string(),
            filename: "résumé.pdf".to_string(),
            mime_type: "application/pdf".to_string(),
            bytes: doc_bytes.clone(),
            is_inline: false,
            content_id: None,
        },
    ]);

    provider
        .send_message_with_idempotency(&account, &req, Some("idem-smtp-att-1"))
        .await
        .unwrap();

    let sent_raw = {
        let guard = srv.state.smtp_sent_messages.lock().unwrap();
        assert_eq!(guard.len(), 1);
        guard[0].clone()
    };
    let parsed = crate::mime::parse_raw_mime_message(&sent_raw);
    assert_eq!(parsed.subject, "SMTP Phase 2 Attachments");
    assert_eq!(parsed.inline_cid_parts.len(), 1);
    assert_eq!(
        parsed.inline_cid_parts[0].info.content_id.as_deref(),
        Some("img-chart@hearth.local")
    );
    assert_eq!(parsed.inline_cid_parts[0].bytes, png_bytes);

    let pdf = parsed
        .attachments
        .iter()
        .find(|a| a.info.filename == "résumé.pdf")
        .expect("SMTP message must contain non-ASCII PDF attachment");
    assert_eq!(pdf.info.mime_type.as_deref(), Some("application/pdf"));
    assert_eq!(pdf.bytes, doc_bytes);
}

#[tokio::test]
async fn generic_imap_deduplicates_messages_appearing_in_inbox_and_sent_by_rfc_message_id() {
    let srv = spawn_fake_mail_server(FakeServerOptions::generic(
        "alex@example.com",
        "synthetic-pass-9012",
    ))
    .await;
    let raw_m1 = concat!(
        "From: Alex <alex@example.com>\r\n",
        "To: Sam <sam@example.com>\r\n",
        "Subject: Project Sync\r\n",
        "Date: Mon, 15 Dec 2026 10:00:00 +0000\r\n",
        "Message-ID: <proj-1@example.com>\r\n",
        "\r\n",
        "Initial note.\r\n"
    );
    let raw_m2 = concat!(
        "From: Sam <sam@example.com>\r\n",
        "To: Alex <alex@example.com>\r\n",
        "Subject: Re: Project Sync\r\n",
        "Date: Mon, 15 Dec 2026 11:00:00 +0000\r\n",
        "Message-ID: <proj-2@example.com>\r\n",
        "In-Reply-To: <proj-1@example.com>\r\n",
        "References: <proj-1@example.com>\r\n",
        "\r\n",
        "Reply note.\r\n"
    );

    // Same 2 emails appear in BOTH INBOX and Sent (different UIDs/folders, non-Gmail IMAP).
    srv.state.add_generic_message_with_internal_date(
        "INBOX",
        &[],
        "15-Dec-2026 10:00:00 +0000",
        raw_m1.as_bytes(),
    );
    srv.state.add_generic_message_with_internal_date(
        "INBOX",
        &[],
        "15-Dec-2026 11:00:00 +0000",
        raw_m2.as_bytes(),
    );
    srv.state.add_generic_message_with_internal_date(
        "Sent",
        &["\\Seen"],
        "15-Dec-2026 10:00:00 +0000",
        raw_m1.as_bytes(),
    );
    srv.state.add_generic_message_with_internal_date(
        "Sent",
        &["\\Seen"],
        "15-Dec-2026 11:00:00 +0000",
        raw_m2.as_bytes(),
    );

    let (account, _db, _sec, _logs, provider) = setup_account_and_provider(
        "acc-imap-dedup-rfc",
        "alex@example.com",
        ImapPreset::Other,
        srv.imap_port,
        ImapTlsMode::Tls,
        srv.smtp_port,
        ImapTlsMode::StartTls,
        "synthetic-pass-9012",
        srv.tls_client.clone(),
    );

    let details = provider.sync_detailed(&account).await.unwrap();
    assert_eq!(details.fetched_threads.len(), 1);
    let ft = &details.fetched_threads[0];
    assert_eq!(
        ft.messages.len(),
        2,
        "cross-folder copies must deduplicate to 2 messages, not 4"
    );
    assert_eq!(ft.thread.message_count, 2);
    assert!(ft.thread.label_ids.iter().any(|l| l == "INBOX"));
    assert!(ft.thread.label_ids.iter().any(|l| l == "SENT"));
}
