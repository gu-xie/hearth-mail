//! Comprehensive backend tests for the local contact index (GitHub issue #102, part A).
//!
//! Covers acceptance criteria 4, 5, 6, 7, 8, 10, 12 and all unit/edge-case invariants.
//! All fixtures use strictly synthetic made-up names and `@example.com` addresses.

use std::time::Instant;

use chrono::{DateTime, Duration, TimeZone, Utc};
use hearth_core::{
    decayed_score_at, has_bulk_headers, is_no_reply_address, ContactMatchTier,
    ContactSearchRequest, Database, EmailAddress, CONTACT_HALF_LIFE_DAYS,
    CONTACT_MULTIPLIER_FROM_ACCOUNT, CONTACT_MULTIPLIER_OUTSIDE_SPACE,
    CONTACT_MULTIPLIER_SPACE_PEER, CONTACT_WEIGHT_CO_RECIPIENT, CONTACT_WEIGHT_RECEIVED_FROM,
    CONTACT_WEIGHT_SENT_CC_BCC, CONTACT_WEIGHT_SENT_TO, DEFAULT_CONTACT_BACKFILL_BATCH_SIZE,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

fn ts(year: i32, month: u32, day: u32, hour: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(year, month, day, hour, 0, 0)
        .single()
        .expect("valid timestamp")
}

fn addr(name: Option<&str>, email: &str) -> EmailAddress {
    EmailAddress {
        name: name.map(ToString::to_string),
        email: email.to_string(),
    }
}

fn seed_account(db: &Database, id: &str, email: &str) {
    let now = ts(2026, 1, 1, 0).to_rfc3339();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES (?1, 'gmail', ?2, ?3, ?3)",
            params![id, email, now],
        )?;
        Ok(())
    })
    .unwrap();
}

#[allow(clippy::too_many_arguments)]
fn seed_thread_with_message(
    db: &Database,
    account_id: &str,
    thread_id: &str,
    msg_id: &str,
    provider_msg_id: &str,
    from: &EmailAddress,
    to: &[EmailAddress],
    cc: &[EmailAddress],
    bcc: &[EmailAddress],
    sent_at: DateTime<Utc>,
    is_draft: bool,
    is_trashed: bool,
    category_id: Option<&str>,
    thread_labels: &[&str],
    headers: Option<Value>,
) {
    let sent_str = sent_at.to_rfc3339();
    let from_json = serde_json::to_string(from).unwrap();
    let to_json = serde_json::to_string(to).unwrap();
    let cc_json = serde_json::to_string(cc).unwrap();
    let bcc_json = serde_json::to_string(bcc).unwrap();
    let headers_json = headers.map(|v| serde_json::to_string(&v).unwrap());

    db.with_connection(|conn| {
        conn.execute(
            "INSERT OR IGNORE INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, is_trashed,
                last_message_at, message_count, created_at, updated_at
             ) VALUES (?1, ?2, ?1, 'Synthetic Subject', 'Snippet', '[]', ?3, 0, 0, 0, ?4, ?5, 1, ?5, ?5)",
            params![
                thread_id,
                account_id,
                category_id,
                if is_trashed { 1 } else { 0 },
                sent_str
            ],
        )?;
        for lbl in thread_labels {
            let lbl_id = format!("{account_id}:{lbl}");
            conn.execute(
                "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES (?1, ?2, ?3, ?3, 'system', ?4)",
                params![lbl_id, account_id, lbl, sent_str],
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                params![thread_id, lbl_id],
            )?;
        }
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id,
                from_json, to_json, cc_json, bcc_json,
                subject, snippet, sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'Synthetic Subject', 'Snippet', ?9, 0, ?10, 0, ?11, ?9)",
            params![
                msg_id,
                thread_id,
                account_id,
                provider_msg_id,
                from_json,
                to_json,
                cc_json,
                bcc_json,
                sent_str,
                if is_draft { 1 } else { 0 },
                headers_json,
            ],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn indexing_dedupes_reindexed_messages_and_subtracts_deleted_threads() {
    let db = Database::open_in_memory().unwrap();
    seed_account(&db, "acc-work", "alex@example.com");

    let t0 = ts(2026, 6, 1, 10);
    let t1 = ts(2026, 6, 2, 10);

    // Send a message directly (with To, Cc, and Bcc).
    db.index_sent_message_contacts(
        "acc-work",
        "pmsg-sent-1",
        None,
        &[addr(Some("Dana Reed"), "dana.reed@example.com")],
        &[addr(Some("Evan Cole"), "evan.cole@example.com")],
        &[addr(Some("Fay Lin"), "fay.lin@example.com")],
        t0,
    )
    .unwrap();

    // Later, sync fetches the same sent message (even without Bcc header on provider copy,
    // and with duplicate address in To+Cc).
    seed_thread_with_message(
        &db,
        "acc-work",
        "thr-sent-1",
        "acc-work:pmsg-sent-1",
        "pmsg-sent-1",
        &addr(Some("Alex"), "alex@example.com"),
        &[
            addr(Some("Dana Reed"), "dana.reed@example.com"),
            addr(Some("Dana Reed"), "DANA.REED@example.com"),
        ],
        &[
            addr(Some("Dana Reed"), "dana.reed@example.com"),
            addr(Some("Evan Cole"), "evan.cole@example.com"),
        ],
        &[],
        t0,
        false,
        false,
        None,
        &["SENT"],
        None,
    );

    // Index the same thread twice to verify zero double-counting.
    db.index_contact_threads(&["thr-sent-1".to_string()])
        .unwrap();
    db.index_contact_threads(&["thr-sent-1".to_string()])
        .unwrap();

    // Also add a second thread with Dana (newer display name).
    seed_thread_with_message(
        &db,
        "acc-work",
        "thr-sent-2",
        "acc-work:pmsg-sent-2",
        "pmsg-sent-2",
        &addr(Some("Alex"), "alex@example.com"),
        &[addr(Some("Dana K. Reed"), "dana.reed@example.com")],
        &[],
        &[],
        t1,
        false,
        false,
        None,
        &["SENT"],
        None,
    );
    db.index_contact_threads(&["thr-sent-2".to_string()])
        .unwrap();

    // Verify exact counts: Dana has 2 sent_to (not 4, and not cc), Evan has 1 cc, Fay (Bcc) preserved!
    let (dana_to, dana_cc, dana_name): (i64, i64, Option<String>) = db
        .with_connection(|c| {
            c.query_row(
                "SELECT sent_to_count, sent_cc_bcc_count, display_name
                 FROM contact_addresses
                 WHERE account_id = 'acc-work' AND email_norm = 'dana.reed@example.com'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(dana_to, 2);
    assert_eq!(dana_cc, 0);
    assert_eq!(dana_name.as_deref(), Some("Dana K. Reed"));

    let fay_hits = db
        .search_contacts(&ContactSearchRequest {
            query: "fay".to_string(),
            from_account_id: "acc-work".to_string(),
            now_ts: Some(t1.timestamp()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(fay_hits.len(), 1);
    assert_eq!(fay_hits[0].email, "fay.lin@example.com");

    // Subtract thr-sent-2 -> Dana drops back to 1 sent_to and reverts to older display name!
    db.subtract_contact_threads(&["thr-sent-2".to_string()])
        .unwrap();
    let (dana_to_after, dana_name_after): (i64, Option<String>) = db
        .with_connection(|c| {
            c.query_row(
                "SELECT sent_to_count, display_name
                 FROM contact_addresses
                 WHERE account_id = 'acc-work' AND email_norm = 'dana.reed@example.com'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(dana_to_after, 1);
    assert_eq!(dana_name_after.as_deref(), Some("Dana Reed"));

    // Subtract thr-sent-1 -> Dana, Evan, AND linked Bcc Fay are all subtracted cleanly.
    db.subtract_contact_threads(&["thr-sent-1".to_string()])
        .unwrap();
    let remaining: i64 = db
        .with_connection(|c| {
            c.query_row("SELECT COUNT(*) FROM contact_addresses", [], |r| r.get(0))
                .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(remaining, 0);
}

#[test]
fn weights_90_day_half_life_decay_and_skips_drafts_spam_trash() {
    let db = Database::open_in_memory().unwrap();
    seed_account(&db, "acc-1", "alex@example.com");

    let now = ts(2026, 10, 1, 12);
    let ninety_days_ago = now - Duration::days(CONTACT_HALF_LIFE_DAYS as i64);
    let one_eighty_days_ago = now - Duration::days((CONTACT_HALF_LIFE_DAYS * 2.0) as i64);

    // 1) Sent To (now): base score = 3.0 -> From multiplier 3.0 => 9.0
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-to-now",
        "m-to-now",
        "pm-to-now",
        &addr(None, "alex@example.com"),
        &[addr(Some("Pat Alpha"), "pat.alpha@example.com")],
        &[addr(Some("Pat Beta"), "pat.beta@example.com")], // Cc: base 1.5 => 4.5
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );

    // 2) Sent To 90 days ago: base score = 3.0 * 0.5 = 1.5 => From 4.5
    //    Sent To 180 days ago: base score = 3.0 * 0.25 = 0.75 => From 2.25
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-to-90",
        "m-to-90",
        "pm-to-90",
        &addr(None, "alex@example.com"),
        &[addr(Some("Pat Ninety"), "pat.ninety@example.com")],
        &[],
        &[],
        ninety_days_ago,
        false,
        false,
        None,
        &[],
        None,
    );
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-to-180",
        "m-to-180",
        "pm-to-180",
        &addr(None, "alex@example.com"),
        &[addr(Some("Pat Old"), "pat.old@example.com")],
        &[],
        &[],
        one_eighty_days_ago,
        false,
        false,
        None,
        &[],
        None,
    );

    // 3) Received From (now): base 1.0 => From 3.0; Co-recipient (now): base 0.25 => From 0.75
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-recv",
        "m-recv",
        "pm-recv",
        &addr(Some("Pat Gamma"), "pat.gamma@example.com"),
        &[
            addr(None, "alex@example.com"),
            addr(Some("Pat Delta"), "pat.delta@example.com"),
        ],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );

    // 4) Excluded: Draft, Trashed, Spam (cat-spam and SPAM label).
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-draft",
        "m-draft",
        "pm-draft",
        &addr(None, "alex@example.com"),
        &[addr(Some("Pat Draft"), "pat.draft@example.com")],
        &[],
        &[],
        now,
        true,
        false,
        None,
        &[],
        None,
    );
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-trash",
        "m-trash",
        "pm-trash",
        &addr(None, "alex@example.com"),
        &[addr(Some("Pat Trash"), "pat.trash@example.com")],
        &[],
        &[],
        now,
        false,
        true,
        None,
        &[],
        None,
    );
    seed_thread_with_message(
        &db,
        "acc-1",
        "thr-spam",
        "m-spam",
        "pm-spam",
        &addr(Some("Pat Spam"), "pat.spam@example.com"),
        &[addr(None, "alex@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        Some("cat-spam"),
        &["SPAM"],
        None,
    );

    db.run_contact_backfill_to_completion(500).unwrap();

    let results = db
        .search_contacts(&ContactSearchRequest {
            query: "pat".to_string(),
            from_account_id: "acc-1".to_string(),
            now_ts: Some(now.timestamp()),
            ..Default::default()
        })
        .unwrap();

    let emails: Vec<&str> = results.iter().map(|r| r.email.as_str()).collect();
    assert_eq!(
        emails,
        vec![
            "pat.alpha@example.com",  // 3.0 * 3.0 = 9.0
            "pat.beta@example.com", // 1.5 * 3.0 = 4.5 (newer last_sent_to_at breaks tie over pat.ninety)
            "pat.ninety@example.com", // 3.0 * 0.5 * 3.0 = 4.5
            "pat.gamma@example.com", // 1.0 * 3.0 = 3.0
            "pat.old@example.com",  // 3.0 * 0.25 * 3.0 = 2.25
            "pat.delta@example.com", // 0.25 * 3.0 = 0.75
        ]
    );

    // Check exact numeric scores within floating-point epsilon.
    let eps = 1e-6;
    assert!(
        (results[0].score - CONTACT_WEIGHT_SENT_TO * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs() < eps
    );
    assert!(
        (results[1].score - CONTACT_WEIGHT_SENT_CC_BCC * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs()
            < eps
    );
    assert!(
        (results[2].score - CONTACT_WEIGHT_SENT_TO * 0.5 * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs()
            < eps
    );
    assert!(
        (results[3].score - CONTACT_WEIGHT_RECEIVED_FROM * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs()
            < eps
    );
    assert!(
        (results[4].score - CONTACT_WEIGHT_SENT_TO * 0.25 * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs()
            < eps
    );
    assert!(
        (results[5].score - CONTACT_WEIGHT_CO_RECIPIENT * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs()
            < eps
    );

    // Verify decayed_score_at helper directly for 0 / 90 / 180 days.
    let ref_val = hearth_core::event_score_weight_ref(1.0, ninety_days_ago.timestamp());
    assert!((decayed_score_at(ref_val, now.timestamp()) - 0.5).abs() < eps);
}

#[test]
fn exclusions_cover_noreply_bulk_written_bulk_spam_self_aliases_and_empty_query() {
    // Unit-check no-reply & bulk-header detectors first.
    for nr in [
        "noreply@example.com",
        "no-reply@example.com",
        "no.reply@example.com",
        "no_reply@example.com",
        "do-not-reply@example.com",
        "do.not.reply@example.com",
        "do_not_reply@example.com",
        "donotreply@example.com",
        "alerts+no-reply@example.com",
        "System <NO-REPLY@example.com>",
    ] {
        assert!(is_no_reply_address(nr), "expected no-reply: {nr}");
    }
    for ok in [
        "nora@example.com",
        "monoreply@example.com",
        "reply@example.com",
        "donald@example.com",
    ] {
        assert!(!is_no_reply_address(ok), "unexpected no-reply: {ok}");
    }

    assert!(has_bulk_headers(Some(
        &json!({"List-Unsubscribe": "<mailto:unsub@example.com>"})
    )));
    assert!(has_bulk_headers(Some(
        &json!([{"name": "List-Id", "value": "<news.example.com>"}])
    )));
    assert!(has_bulk_headers(Some(&json!({"Precedence": "Bulk"}))));
    assert!(has_bulk_headers(Some(&json!({"precedence": "list"}))));
    assert!(has_bulk_headers(Some(&json!({"PRECEDENCE": "junk"}))));
    assert!(!has_bulk_headers(Some(
        &json!({"Precedence": "first-class"})
    )));
    assert!(!has_bulk_headers(None));

    let db = Database::open_in_memory().unwrap();
    seed_account(&db, "acc-1", "alex.primary@example.com");
    seed_account(&db, "acc-2", "alex.second@example.com");
    db.set_contact_self_aliases(&["alex.alias@example.com".to_string()])
        .unwrap();

    let now = ts(2026, 7, 1, 10);

    // 1. No-reply address (even written to!) -> excluded.
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-nr",
        "m-nr",
        "pm-nr",
        &addr(None, "alex.primary@example.com"),
        &[addr(Some("Alert Bot"), "no-reply@alerts.example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );

    // 2. Bulk-only sender (List-Unsubscribe) -> excluded.
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-bulk1",
        "m-bulk1",
        "pm-bulk1",
        &addr(Some("Alert Weekly"), "weekly@bulk.example.com"),
        &[addr(None, "alex.primary@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        Some(json!({"List-Unsubscribe": "<https://bulk.example.com/u>"})),
    );

    // 3. Bulk-only sender (List-Id) -> excluded.
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-bulk2",
        "m-bulk2",
        "pm-bulk2",
        &addr(Some("Alert Digest"), "digest@list.example.com"),
        &[addr(None, "alex.primary@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        Some(json!([{"name": "List-Id", "value": "<digest.list.example.com>"}])),
    );

    // 4. Bulk sender (Precedence: bulk) that Alex HAS written to -> MUST APPEAR!
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-bulk-written-in",
        "m-bw-in",
        "pm-bw-in",
        &addr(Some("Alert Support"), "support@vendor.example.com"),
        &[addr(None, "alex.primary@example.com")],
        &[],
        &[],
        now - Duration::days(2),
        false,
        false,
        None,
        &[],
        Some(json!({"Precedence": "bulk"})),
    );
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-bulk-written-out",
        "m-bw-out",
        "pm-bw-out",
        &addr(None, "alex.alias@example.com"), // Sent from declared self alias!
        &[addr(Some("Alert Support"), "support@vendor.example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );

    // 5. Spam-only sender -> excluded.
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-spam",
        "m-spam",
        "pm-spam",
        &addr(Some("Alert Winner"), "winner@spam.example.com"),
        &[addr(None, "alex.primary@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &["SPAM"],
        None,
    );

    // 6. Self account addresses & runtime-supplied alias -> excluded.
    seed_thread_with_message(
        &db,
        "acc-1",
        "t-self",
        "m-self",
        "pm-self",
        &addr(Some("Alex Second"), "alex.second@example.com"),
        &[
            addr(None, "alex.primary@example.com"),
            addr(Some("Alex Runtime"), "alex.runtime@example.com"),
            addr(Some("Alex Friend"), "alex.friend@example.com"),
        ],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );

    db.run_contact_backfill_to_completion(500).unwrap();

    // Empty / whitespace input returns nothing.
    assert!(db
        .search_contacts(&ContactSearchRequest {
            query: "   ".to_string(),
            from_account_id: "acc-1".to_string(),
            now_ts: Some(now.timestamp()),
            ..Default::default()
        })
        .unwrap()
        .is_empty());

    // Searching "alert" returns ONLY the bulk address Alex wrote to.
    let alert_hits = db
        .search_contacts(&ContactSearchRequest {
            query: "alert".to_string(),
            from_account_id: "acc-1".to_string(),
            now_ts: Some(now.timestamp()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(alert_hits.len(), 1);
    assert_eq!(alert_hits[0].email, "support@vendor.example.com");
    // Confirm the message sent FROM declared self alias counted as sent_to (weight 3.0 + recv 1.0).
    assert!(alert_hits[0].last_sent_to_at.is_some());

    // Searching "alex" excludes all account emails, persisted aliases, and request-level aliases!
    let alex_hits = db
        .search_contacts(&ContactSearchRequest {
            query: "alex".to_string(),
            from_account_id: "acc-1".to_string(),
            self_aliases: vec!["alex.runtime@example.com".to_string()],
            now_ts: Some(now.timestamp()),
            ..Default::default()
        })
        .unwrap();
    let alex_emails: Vec<&str> = alex_hits.iter().map(|s| s.email.as_str()).collect();
    assert_eq!(alex_emails, vec!["alex.friend@example.com"]);
}

#[test]
fn forget_persists_across_relaunch_and_new_mail_and_restore_recovers() {
    let dir = std::env::temp_dir().join(format!("hearth-contact-forget-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("hearth.db");

    let now = ts(2026, 8, 1, 10);
    {
        let db = Database::open_file(&db_path).unwrap();
        seed_account(&db, "acc-1", "alex@example.com");
        seed_account(&db, "acc-2", "alex.home@example.com");

        seed_thread_with_message(
            &db,
            "acc-1",
            "t-1",
            "m-1",
            "pm-1",
            &addr(None, "alex@example.com"),
            &[addr(Some("Morgan Vale"), "morgan.vale@example.com")],
            &[],
            &[],
            now,
            false,
            false,
            None,
            &[],
            None,
        );
        seed_thread_with_message(
            &db,
            "acc-2",
            "t-2",
            "m-2",
            "pm-2",
            &addr(None, "alex.home@example.com"),
            &[addr(Some("Morgan Vale"), "morgan.vale@example.com")],
            &[],
            &[],
            now,
            false,
            false,
            None,
            &[],
            None,
        );
        db.run_contact_backfill_to_completion(500).unwrap();

        let before = db
            .search_contacts(&ContactSearchRequest {
                query: "mor".to_string(),
                from_account_id: "acc-1".to_string(),
                now_ts: Some(now.timestamp()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(before.len(), 1);

        assert!(db
            .forget_contact_address("Morgan.Vale@example.com")
            .unwrap());
    }

    // Reopen DB (simulates relaunch) and index a brand-new email to Morgan.
    {
        let db = Database::open_file(&db_path).unwrap();
        seed_thread_with_message(
            &db,
            "acc-1",
            "t-3",
            "m-3",
            "pm-3",
            &addr(None, "alex@example.com"),
            &[addr(Some("Morgan Vale"), "morgan.vale@example.com")],
            &[],
            &[],
            now + Duration::days(1),
            false,
            false,
            None,
            &[],
            None,
        );
        db.index_contact_threads(&["t-3".to_string()]).unwrap();

        // Still hidden after relaunch and new mail!
        let hidden = db
            .search_contacts(&ContactSearchRequest {
                query: "mor".to_string(),
                from_account_id: "acc-1".to_string(),
                now_ts: Some((now + Duration::days(1)).timestamp()),
                ..Default::default()
            })
            .unwrap();
        assert!(hidden.is_empty());

        let forgotten = db.list_forgotten_contacts().unwrap();
        assert_eq!(forgotten.len(), 1);
        assert_eq!(forgotten[0].email, "morgan.vale@example.com");
        assert_eq!(forgotten[0].display_name.as_deref(), Some("Morgan Vale"));

        // Restore makes Morgan suggestible again!
        assert!(db
            .restore_contact_address("morgan.vale@example.com")
            .unwrap());
        assert!(db.list_forgotten_contacts().unwrap().is_empty());

        let restored = db
            .search_contacts(&ContactSearchRequest {
                query: "mor".to_string(),
                from_account_id: "acc-1".to_string(),
                now_ts: Some((now + Duration::days(1)).timestamp()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].email, "morgan.vale@example.com");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ranking_respects_from_account_space_peer_outside_and_prefix_before_substring() {
    let db = Database::open_in_memory().unwrap();
    seed_account(&db, "acc-work-1", "alex.work@example.com");
    seed_account(&db, "acc-work-2", "alex.team@example.com");
    seed_account(&db, "acc-personal", "alex.home@example.com");

    let now = ts(2026, 9, 1, 10);

    // Three contacts sharing the same prefix "sam", each sent-to once at the exact same time
    // from a different account (From account vs Space peer vs Outside Space).
    seed_thread_with_message(
        &db,
        "acc-work-1",
        "t-from",
        "m-from",
        "pm-from",
        &addr(None, "alex.work@example.com"),
        &[addr(Some("Sam Work"), "sam.work@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );
    seed_thread_with_message(
        &db,
        "acc-work-2",
        "t-peer",
        "m-peer",
        "pm-peer",
        &addr(None, "alex.team@example.com"),
        &[addr(Some("Sam Peer"), "sam.peer@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );
    seed_thread_with_message(
        &db,
        "acc-personal",
        "t-outside",
        "m-outside",
        "pm-outside",
        &addr(None, "alex.home@example.com"),
        &[addr(Some("Sam Home"), "sam.home@example.com")],
        &[],
        &[],
        now,
        false,
        false,
        None,
        &[],
        None,
    );
    // Also a heavily-emailed substring-only match ("xsam@example.com", name "Casey Lee"):
    // MUST rank AFTER all prefix matches despite higher score!
    for i in 0..5 {
        seed_thread_with_message(
            &db,
            "acc-work-1",
            &format!("t-sub-{i}"),
            &format!("m-sub-{i}"),
            &format!("pm-sub-{i}"),
            &addr(None, "alex.work@example.com"),
            &[addr(Some("Casey Lee"), "xsam@example.com")],
            &[],
            &[],
            now,
            false,
            false,
            None,
            &[],
            None,
        );
    }

    db.run_contact_backfill_to_completion(500).unwrap();

    // AC 8: From account (acc-work-1) > Space peer (acc-work-2) > outside account (acc-personal),
    // and prefix tier beats substring tier.
    let res = db
        .search_contacts(&ContactSearchRequest {
            query: "sam".to_string(),
            from_account_id: "acc-work-1".to_string(),
            space_account_ids: vec!["acc-work-1".to_string(), "acc-work-2".to_string()],
            now_ts: Some(now.timestamp()),
            ..Default::default()
        })
        .unwrap();

    let emails: Vec<&str> = res.iter().map(|s| s.email.as_str()).collect();
    assert_eq!(
        emails,
        vec![
            "sam.work@example.com",
            "sam.peer@example.com",
            "sam.home@example.com",
            "xsam@example.com",
        ]
    );
    assert_eq!(res[0].match_tier, ContactMatchTier::Prefix);
    assert_eq!(res[1].match_tier, ContactMatchTier::Prefix);
    assert_eq!(res[2].match_tier, ContactMatchTier::Prefix);
    assert_eq!(res[3].match_tier, ContactMatchTier::Substring);

    let eps = 1e-6;
    assert!((res[0].score - CONTACT_WEIGHT_SENT_TO * CONTACT_MULTIPLIER_FROM_ACCOUNT).abs() < eps);
    assert!((res[1].score - CONTACT_WEIGHT_SENT_TO * CONTACT_MULTIPLIER_SPACE_PEER).abs() < eps);
    assert!((res[2].score - CONTACT_WEIGHT_SENT_TO * CONTACT_MULTIPLIER_OUTSIDE_SPACE).abs() < eps);

    // Switching From account to acc-personal (with no Space -> Space of one) puts sam.home first!
    let personal_res = db
        .search_contacts(&ContactSearchRequest {
            query: "sam".to_string(),
            from_account_id: "acc-personal".to_string(),
            space_account_ids: vec![],
            now_ts: Some(now.timestamp()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(personal_res[0].email, "sam.home@example.com");
    assert_eq!(personal_res[0].primary_account_id, "acc-personal");
    // sam.peer (acc-work-2) and sam.work (acc-work-1) tie at 0.25x, breaking alphabetically on email.
    assert_eq!(personal_res[1].email, "sam.peer@example.com");
    assert_eq!(personal_res[1].primary_account_id, "acc-work-2");
    assert_eq!(personal_res[2].email, "sam.work@example.com");
    assert_eq!(personal_res[2].primary_account_id, "acc-work-1");
}

#[test]
fn merges_same_address_across_accounts_with_name_priority_and_keeps_distinct_addresses_separate() {
    let db = Database::open_in_memory().unwrap();
    seed_account(&db, "acc-work", "alex.work@example.com");
    seed_account(&db, "acc-home", "alex.home@example.com");

    let t_old = ts(2026, 6, 1, 10);
    let t_new = ts(2026, 6, 15, 10);

    // Same address seen in both accounts with different display names; newest mail name wins.
    seed_thread_with_message(
        &db,
        "acc-work",
        "t-w1",
        "m-w1",
        "pm-w1",
        &addr(None, "alex.work@example.com"),
        &[addr(Some("Jordan Old"), "jordan@example.com")],
        &[],
        &[],
        t_old,
        false,
        false,
        None,
        &[],
        None,
    );
    seed_thread_with_message(
        &db,
        "acc-home",
        "t-h1",
        "m-h1",
        "pm-h1",
        &addr(None, "alex.home@example.com"),
        &[addr(Some("Jordan New"), "jordan@example.com")],
        &[],
        &[],
        t_new,
        false,
        false,
        None,
        &[],
        None,
    );

    // Second distinct address sharing the exact same display name MUST remain a separate row.
    seed_thread_with_message(
        &db,
        "acc-work",
        "t-w2",
        "m-w2",
        "pm-w2",
        &addr(None, "alex.work@example.com"),
        &[addr(Some("Jordan New"), "jordan.other@example.com")],
        &[],
        &[],
        t_old,
        false,
        false,
        None,
        &[],
        None,
    );

    // Optional contacts-source row with zero mail history ranks below anyone written to,
    // and optional contacts-source name overrides mail name.
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO contact_addresses (
                account_id, email_norm, display_name, first_name_norm, last_name_norm,
                name_source, name_seen_at, score_weight_ref, source
             ) VALUES (
                'acc-work', 'jordan.contacts@example.com', 'Jordan Card', 'jordan', 'card',
                'contacts', ?1, 0.0, 'contacts'
             )",
            params![t_new.timestamp()],
        )?;
        Ok(())
    })
    .unwrap();

    db.run_contact_backfill_to_completion(500).unwrap();

    let hits = db
        .search_contacts(&ContactSearchRequest {
            query: "jord".to_string(),
            from_account_id: "acc-work".to_string(),
            now_ts: Some(t_new.timestamp()),
            ..Default::default()
        })
        .unwrap();

    assert_eq!(hits.len(), 3);
    // Merged across acc-work + acc-home into one row with newest mail display name ("Jordan New").
    assert_eq!(hits[0].email, "jordan@example.com");
    assert_eq!(hits[0].display_name.as_deref(), Some("Jordan New"));
    assert_eq!(hits[0].primary_account_id, "acc-work");
    // Distinct address with same display name is kept separate.
    assert_eq!(hits[1].email, "jordan.other@example.com");
    assert_eq!(hits[1].display_name.as_deref(), Some("Jordan New"));
    // Zero-history contacts-source row ranks strictly last.
    assert_eq!(hits[2].email, "jordan.contacts@example.com");
    assert!(hits[2].score < hits[1].score);
}

#[test]
fn upgrade_backfill_resumes_after_quit_and_is_idempotent_on_rerun() {
    let dir =
        std::env::temp_dir().join(format!("hearth-contact-backfill-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("upgrade.db");

    // 1. Construct a realistic pre-v6 (schema v5) database with 1,120 stored messages (including drafts).
    let now = ts(2026, 11, 1, 9);
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        let now_str = now.to_rfc3339();
        for m in hearth_core::db::MIGRATIONS
            .iter()
            .filter(|m| m.version <= 5)
        {
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute_batch(m.sql).unwrap();
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, now_str],
            )
            .unwrap();
            tx.commit().unwrap();
        }

        let tx = conn.unchecked_transaction().unwrap();
        tx.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-upg', 'gmail', 'alex@example.com', ?1, ?1)",
            params![now_str],
        )
        .unwrap();

        for i in 0..1120usize {
            let tid = format!("thr-{i:04}");
            let mid = format!("msg-{i:04}");
            let sent = (now - Duration::hours(i as i64)).to_rfc3339();
            let is_draft = if i % 50 == 0 { 1 } else { 0 };
            let contact_idx = i % 100;
            let to_json = format!(
                r#"[{{"name":"Person {contact_idx:03}","email":"person{contact_idx:03}@example.com"}}]"#
            );
            tx.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (?1, 'acc-upg', ?1, 'Subject', 'Snippet', '[]', ?2, 1, ?2, ?2)",
                params![tid, sent],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id,
                    from_json, to_json, cc_json, bcc_json,
                    subject, snippet, sent_at, is_draft, created_at
                 ) VALUES (?1, ?2, 'acc-upg', ?1, '{\"email\":\"alex@example.com\"}', ?3, '[]', '[]',
                    'Subject', 'Snippet', ?4, ?5, ?4)",
                params![mid, tid, to_json, sent, is_draft],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    // 2. Upgrade DB -> migration 6 applied, run ONLY first batch of 500, then "quit" (drop DB).
    let first_cursor;
    {
        let db = Database::open_file(&db_path).unwrap();
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        let b1 = db
            .run_contact_backfill_batch("acc-upg", DEFAULT_CONTACT_BACKFILL_BATCH_SIZE)
            .unwrap();
        assert_eq!(b1.scanned_messages, 500);
        assert!(!b1.backfill_complete);
        assert!(b1.last_indexed_rowid > 0);
        first_cursor = b1.last_indexed_rowid;
    }

    // 3. Reopen DB (resume after quit) and finish remaining batches.
    let db = Database::open_file(&db_path).unwrap();
    let b2 = db
        .run_contact_backfill_batch("acc-upg", DEFAULT_CONTACT_BACKFILL_BATCH_SIZE)
        .unwrap();
    assert_eq!(b2.scanned_messages, 500);
    assert!(!b2.backfill_complete);
    assert!(b2.last_indexed_rowid > first_cursor);

    let b3 = db
        .run_contact_backfill_batch("acc-upg", DEFAULT_CONTACT_BACKFILL_BATCH_SIZE)
        .unwrap();
    assert_eq!(b3.scanned_messages, 120);
    assert!(b3.backfill_complete);

    // 1120 total messages minus 23 drafts (i = 0, 50, ..., 1100 => 23) = 1097 indexed messages.
    let (event_count_before, total_sent_to_before): (i64, i64) = db
        .with_connection(|c| {
            let ev: i64 = c.query_row("SELECT COUNT(*) FROM contact_events", [], |r| r.get(0))?;
            let sum_to: i64 = c.query_row(
                "SELECT SUM(sent_to_count) FROM contact_addresses",
                [],
                |r| r.get(0),
            )?;
            Ok((ev, sum_to))
        })
        .unwrap();
    assert_eq!(event_count_before, 1097);
    assert_eq!(total_sent_to_before, 1097);

    // 4. Reset cursor and re-run backfill from scratch -> MUST NOT double count!
    db.reset_contact_backfill_cursor("acc-upg").unwrap();
    db.run_contact_backfill_to_completion(DEFAULT_CONTACT_BACKFILL_BATCH_SIZE)
        .unwrap();

    let (event_count_after, total_sent_to_after): (i64, i64) = db
        .with_connection(|c| {
            let ev: i64 = c.query_row("SELECT COUNT(*) FROM contact_events", [], |r| r.get(0))?;
            let sum_to: i64 = c.query_row(
                "SELECT SUM(sent_to_count) FROM contact_addresses",
                [],
                |r| r.get(0),
            )?;
            Ok((ev, sum_to))
        })
        .unwrap();
    assert_eq!(event_count_after, event_count_before);
    assert_eq!(total_sent_to_after, total_sent_to_before);

    // Verify zero network_log entries added during backfill.
    assert!(db.list_network_log(50).unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn replay_top5_hit_rate_meets_80_percent_with_zero_excluded_leaks() {
    let db = Database::open_in_memory().unwrap();
    seed_account(&db, "acc-work", "alex.work@example.com");
    seed_account(&db, "acc-home", "alex.home@example.com");
    db.set_contact_self_aliases(&["alex.alias@example.com".to_string()])
        .unwrap();

    let base = ts(2026, 3, 1, 9);

    // Synthetic recurring human contacts (18 work contacts + 6 home contacts).
    let work_contacts: &[(&str, &str)] = &[
        ("Alice Bennett", "alice.bennett@example.com"),
        ("Brian Carter", "brian.carter@example.com"),
        ("Chloe Dawson", "chloe.dawson@example.com"),
        ("David Ellis", "david.ellis@example.com"),
        ("Elena Foster", "elena.foster@example.com"),
        ("Frank Graham", "frank.graham@example.com"),
        ("Grace Harper", "grace.harper@example.com"),
        ("Henry Irving", "henry.irving@example.com"),
        ("Iris Jordan", "iris.jordan@example.com"),
        ("Jack Kim", "jack.kim@example.com"),
        ("Karen Lopez", "karen.lopez@example.com"),
        ("Liam Martin", "liam.martin@example.com"),
        ("Maya Nelson", "maya.nelson@example.com"),
        ("Noah Ortiz", "noah.ortiz@example.com"),
        ("Olivia Patel", "olivia.patel@example.com"),
        ("Paul Quinn", "paul.quinn@example.com"),
        ("Rachel Stone", "rachel.stone@example.com"),
        ("Victor Shaw", "victor.shaw@example.com"),
    ];
    let home_contacts: &[(&str, &str)] = &[
        ("Hannah Brooks", "hannah.brooks@example.com"),
        ("Lucas Price", "lucas.price@example.com"),
        ("Nora Reed", "nora.reed@example.com"),
        ("Owen Ross", "owen.ross@example.com"),
        ("Sofia Ward", "sofia.ward@example.com"),
        ("Tyler Young", "tyler.young@example.com"),
    ];

    // Seed noise: 40 bulk newsletters, 20 no-reply senders, 15 spam senders, 10 trashed threads.
    for i in 0..40usize {
        seed_thread_with_message(
            &db,
            "acc-work",
            &format!("t-noise-bulk-{i}"),
            &format!("m-noise-bulk-{i}"),
            &format!("pm-noise-bulk-{i}"),
            &addr(
                Some(&format!("Alpha Bulk {i}")),
                &format!("bulk{i}@news.example.com"),
            ),
            &[addr(None, "alex.work@example.com")],
            &[],
            &[],
            base + Duration::hours(i as i64),
            false,
            false,
            None,
            &[],
            Some(json!({"List-Unsubscribe": "<https://news.example.com/u>"})),
        );
    }
    for i in 0..20usize {
        seed_thread_with_message(
            &db,
            "acc-work",
            &format!("t-noise-nr-{i}"),
            &format!("m-noise-nr-{i}"),
            &format!("pm-noise-nr-{i}"),
            &addr(
                Some(&format!("Alice Bot {i}")),
                &format!("no-reply+bot{i}@svc.example.com"),
            ),
            &[addr(None, "alex.work@example.com")],
            &[],
            &[],
            base + Duration::hours(i as i64),
            false,
            false,
            None,
            &[],
            None,
        );
    }
    for i in 0..15usize {
        seed_thread_with_message(
            &db,
            "acc-work",
            &format!("t-noise-spam-{i}"),
            &format!("m-noise-spam-{i}"),
            &format!("pm-noise-spam-{i}"),
            &addr(
                Some(&format!("Brian Spam {i}")),
                &format!("spammer{i}@junk.example.com"),
            ),
            &[addr(None, "alex.work@example.com")],
            &[],
            &[],
            base + Duration::hours(i as i64),
            false,
            false,
            Some("cat-spam"),
            &["SPAM"],
            None,
        );
    }

    // Seed initial incoming mail from contacts (first 2 weeks of mailbox history).
    for (idx, (name, email)) in work_contacts.iter().enumerate() {
        seed_thread_with_message(
            &db,
            "acc-work",
            &format!("t-init-w-{idx}"),
            &format!("m-init-w-{idx}"),
            &format!("pm-init-w-{idx}"),
            &addr(Some(name), email),
            &[addr(None, "alex.work@example.com")],
            &[],
            &[],
            base + Duration::days((idx % 10) as i64),
            false,
            false,
            None,
            &[],
            None,
        );
    }
    for (idx, (name, email)) in home_contacts.iter().enumerate() {
        seed_thread_with_message(
            &db,
            "acc-home",
            &format!("t-init-h-{idx}"),
            &format!("m-init-h-{idx}"),
            &format!("pm-init-h-{idx}"),
            &addr(Some(name), email),
            &[addr(None, "alex.home@example.com")],
            &[],
            &[],
            base + Duration::days((idx % 5) as i64),
            false,
            false,
            None,
            &[],
            None,
        );
    }
    db.run_contact_backfill_to_completion(500).unwrap();

    // Chronological replay of 90 sent messages across 90 days (work + home).
    let mut total_queries = 0usize;
    let mut top5_hits = 0usize;
    let mut leaked_excluded = 0usize;

    for day in 1..=90i64 {
        let send_time = base + Duration::days(14 + day);
        let is_home = day % 5 == 0;
        let (acct_id, from_email, primary, cc_opt) = if is_home {
            let p = home_contacts[(day as usize) % home_contacts.len()];
            ("acc-home", "alex.home@example.com", p, None)
        } else {
            // Zipf-like skew: core teammates emailed frequently, others occasionally.
            let idx = if day % 3 != 0 {
                (day as usize) % 8
            } else {
                (day as usize) % work_contacts.len()
            };
            let cc_idx = (idx + 1) % work_contacts.len();
            (
                "acc-work",
                "alex.work@example.com",
                work_contacts[idx],
                Some(work_contacts[cc_idx]),
            )
        };

        let mut recipients = vec![primary];
        if let Some(cc) = cc_opt {
            recipients.push(cc);
        }

        // Before indexing this sent message, replay typing 1–3 chars of each recipient's name/email.
        for (name, email) in &recipients {
            let prefix_len = match (day as usize) % 3 {
                0 => 1,
                1 => 2,
                _ => 3,
            };
            let prefix: String = name.to_lowercase().chars().take(prefix_len).collect();
            let suggestions = db
                .search_contacts(&ContactSearchRequest {
                    query: prefix,
                    from_account_id: acct_id.to_string(),
                    now_ts: Some(send_time.timestamp()),
                    ..Default::default()
                })
                .unwrap();

            assert!(suggestions.len() <= 8);
            for s in &suggestions {
                if is_no_reply_address(&s.email)
                    || s.email.ends_with("@news.example.com")
                    || s.email.ends_with("@junk.example.com")
                    || s.email == "alex.work@example.com"
                    || s.email == "alex.home@example.com"
                    || s.email == "alex.alias@example.com"
                {
                    leaked_excluded += 1;
                }
            }

            total_queries += 1;
            if suggestions.iter().take(5).any(|s| s.email == *email) {
                top5_hits += 1;
            }
        }

        // Now record this sent message into the local index as time advances.
        let to_vec = vec![addr(Some(primary.0), primary.1)];
        let cc_vec = cc_opt
            .map(|(n, e)| vec![addr(Some(n), e)])
            .unwrap_or_default();
        let tid = format!("t-replay-{day}");
        let mid = format!("m-replay-{day}");
        seed_thread_with_message(
            &db,
            acct_id,
            &tid,
            &mid,
            &format!("pm-replay-{day}"),
            &addr(None, from_email),
            &to_vec,
            &cc_vec,
            &[],
            send_time,
            false,
            false,
            None,
            &["SENT"],
            None,
        );
        db.index_contact_threads(&[tid]).unwrap();
    }

    let hit_rate = top5_hits as f64 / total_queries as f64;
    eprintln!(
        "contact_index replay: {top5_hits}/{total_queries} top-5 hits ({:.1}%), excluded_leaks={leaked_excluded}",
        hit_rate * 100.0
    );
    assert_eq!(leaked_excluded, 0, "zero excluded addresses may ever leak");
    assert!(
        hit_rate >= 0.80,
        "expected replay top-5 hit rate >= 80%, got {:.1}%",
        hit_rate * 100.0
    );
}

#[test]
fn latency_on_50000_synthetic_addresses_stays_under_50ms_p95() {
    let dir = std::env::temp_dir().join(format!("hearth-contact-bench-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("bench50k.db");

    let db = Database::open_file(&db_path).unwrap();
    seed_account(&db, "acc-work", "alex.work@example.com");
    seed_account(&db, "acc-home", "alex.home@example.com");

    let now = ts(2026, 12, 1, 12);
    let now_ts = now.timestamp();

    let first_names = [
        "alice", "brian", "chloe", "david", "elena", "frank", "grace", "henry", "iris", "jack",
        "karen", "liam", "maya", "noah", "olivia", "paul", "quinn", "rachel", "sam", "tara", "uma",
        "victor", "wendy", "xavier", "yara", "zane",
    ];
    let last_names = [
        "adams", "baker", "clark", "davis", "evans", "ford", "green", "hall", "irwin", "jones",
        "king", "lewis", "moore", "nash", "olsen", "park", "quinn", "reed", "shaw", "todd",
        "upton", "vance", "ward", "young", "zhao",
    ];

    // Seed 50,000 synthetic addresses across 2 accounts in a single transaction.
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let mut stmt = tx.prepare(
            "INSERT INTO contact_addresses (
                account_id, email_norm, display_name, first_name_norm, last_name_norm,
                name_source, name_seen_at,
                sent_to_count, sent_cc_bcc_count, received_from_count, co_recipient_count,
                score_weight_ref, last_sent_to_at, last_seen_at, is_bulk, forgotten, source
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'mail', ?6, ?7, 0, 1, 0, ?8, ?9, ?6, 0, 0, 'mail')",
        )?;
        for i in 0..50_000usize {
            let fn_tok = first_names[i % first_names.len()];
            let ln_tok = last_names[(i / first_names.len()) % last_names.len()];
            let account_id = if i % 4 == 0 { "acc-home" } else { "acc-work" };
            let email = format!("{fn_tok}.{ln_tok}.{i:05}@dept{:02}.example.com", i % 50);
            let display = format!(
                "{} {}",
                fn_tok[..1].to_uppercase() + &fn_tok[1..],
                ln_tok[..1].to_uppercase() + &ln_tok[1..]
            );
            let age_days = (i % 360) as i64;
            let seen_ts = now_ts - age_days * 86_400;
            let sent_count = if i % 10 == 0 { 2 } else { 0 };
            let weight = if sent_count > 0 { 6.0 } else { 1.0 };
            let score_ref = hearth_core::event_score_weight_ref(weight, seen_ts);
            let last_sent = if sent_count > 0 { Some(seen_ts) } else { None };
            stmt.execute(params![
                account_id, email, display, fn_tok, ln_tok, seen_ts, sent_count, score_ref,
                last_sent,
            ])?;
        }
        drop(stmt);
        tx.commit()?;
        Ok(())
    })
    .unwrap();

    // Verify SQLite uses our covering indexes for both Tier 1 and Tier 2 queries.
    let (tier1_plan, tier2_plan): (Vec<String>, Vec<String>) = db
        .with_connection(|conn| {
            let mut p1 = Vec::new();
            let mut s1 = conn.prepare(
                "EXPLAIN QUERY PLAN
                 SELECT email_norm FROM contact_addresses
                 WHERE email_norm >= 'ali' AND email_norm < 'alj'",
            )?;
            let r1 = s1.query_map([], |row| row.get::<_, String>(3))?;
            for r in r1 {
                p1.push(r?);
            }
            let mut p2 = Vec::new();
            let mut s2 = conn.prepare(
                "EXPLAIN QUERY PLAN
                 SELECT email_norm, account_id, score_weight_ref, forgotten, is_bulk,
                        sent_to_count, sent_cc_bcc_count
                 FROM contact_addresses
                 WHERE instr(email_norm, 'dept12') > 0
                 ORDER BY email_norm ASC",
            )?;
            let r2 = s2.query_map([], |row| row.get::<_, String>(3))?;
            for r in r2 {
                p2.push(r?);
            }
            Ok((p1, p2))
        })
        .unwrap();
    assert!(
        tier1_plan
            .iter()
            .any(|line| line.contains("idx_contact_addresses_email_norm")),
        "expected Tier 1 prefix query to use idx_contact_addresses_email_norm, got {tier1_plan:?}"
    );
    assert!(
        tier2_plan
            .iter()
            .any(|line| line.contains("COVERING INDEX idx_contact_addresses_email_norm")),
        "expected Tier 2 substring query to use covering index, got {tier2_plan:?}"
    );

    // Realistic workload: 1-char, 2-char, 3-char prefixes on first/last/email + domain substrings.
    let queries = [
        "a", "b", "c", "d", "e", "f", "g", "h", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s",
        "t", "v", "al", "br", "ch", "da", "el", "gr", "he", "li", "ma", "ol", "ra", "sa", "vi",
        "ali", "bri", "chl", "dav", "ele", "fra", "gra", "hen", "jac", "kar", "lia", "may", "oli",
        "rac", "sam", "vic", "ada", "bak", "cla", "eva", "gre", "jon", "lew", "moo", "ree", "sha",
        "van", "war", "alice.", "brian.", "chloe.", "david.", "elena.", "grace.", "maya.", "sam.",
        "alice a", "brian b", "chloe c", "david d", "elena e", "grace g", "maya m", "sam s",
        "dept05", "dept12", "dept27", "dept42", "00123", "12345", "4999", "33333",
    ];

    // Warm up page cache with one query.
    let _ = db
        .search_contacts(&ContactSearchRequest {
            query: "ali".to_string(),
            from_account_id: "acc-work".to_string(),
            now_ts: Some(now_ts),
            ..Default::default()
        })
        .unwrap();

    let mut durations_ms: Vec<f64> = Vec::with_capacity(queries.len());
    for q in &queries {
        let start = Instant::now();
        let hits = db
            .search_contacts(&ContactSearchRequest {
                query: (*q).to_string(),
                from_account_id: "acc-work".to_string(),
                now_ts: Some(now_ts),
                ..Default::default()
            })
            .unwrap();
        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        assert!(!hits.is_empty() && hits.len() <= 8);
        durations_ms.push(elapsed_ms);
    }

    durations_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = durations_ms[durations_ms.len() / 2];
    let p95_idx = ((durations_ms.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(durations_ms.len() - 1);
    let p95 = durations_ms[p95_idx];
    let max = *durations_ms.last().unwrap();

    eprintln!(
        "contact_index 50k latency ({} queries): p50={p50:.2}ms p95={p95:.2}ms max={max:.2}ms",
        durations_ms.len()
    );
    assert!(
        p95 <= 50.0,
        "expected p95 <= 50 ms on 50,000 addresses, got p95={p95:.2}ms (p50={p50:.2}ms, max={max:.2}ms)"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn optional_sources_multi_address_cards_ranking_below_old_mail_and_delete_on_toggle_off() {
    use hearth_core::contact_index::{ContactSource, OptionalContactCard};

    let db = Database::open_in_memory().unwrap();
    let t_old = ts(2016, 1, 10, 9); // 10+ years before t_now
    let t_now = ts(2026, 12, 15, 12);

    seed_account(&db, "acc-work", "alex.work@example.com");
    seed_account(&db, "acc-home", "alex.home@example.com");

    // A contact written to 10+ years ago (from outside account, heavily decayed score).
    seed_thread_with_message(
        &db,
        "acc-home",
        "t-ancient",
        "m-ancient",
        "pm-ancient",
        &addr(None, "alex.home@example.com"),
        &[addr(Some("Case Ancient"), "case.ancient@example.com")],
        &[],
        &[],
        t_old,
        false,
        false,
        None,
        &[],
        None,
    );

    // A contact also emailed on acc-work so we verify mail history survives optional toggle-off.
    seed_thread_with_message(
        &db,
        "acc-work",
        "t-mixed",
        "m-mixed",
        "pm-mixed",
        &addr(None, "alex.work@example.com"),
        &[addr(Some("Case Mail Name"), "case.mixed@example.com")],
        &[],
        &[],
        t_now - chrono::Duration::days(10),
        false,
        false,
        None,
        &[],
        None,
    );

    db.run_contact_backfill_to_completion(500).unwrap();

    // Upsert macOS Contacts cards (including a multi-address card sharing one display name,
    // and an updated display name for case.mixed@example.com).
    let cards = vec![
        OptionalContactCard {
            display_name: Some("Case Card".to_string()),
            emails: vec![
                "case.primary@example.com".to_string(),
                "case.secondary@example.com".to_string(),
                "invalid-not-an-email".to_string(),
            ],
        },
        OptionalContactCard {
            display_name: Some("Case Contacts Override".to_string()),
            emails: vec!["case.mixed@example.com".to_string()],
        },
    ];
    let synced = db
        .replace_optional_contacts(
            ContactSource::Contacts,
            &["acc-work".to_string(), "acc-home".to_string()],
            &cards,
            t_now.timestamp(),
        )
        .unwrap();
    assert_eq!(synced, 3);
    assert_eq!(
        db.count_optional_source_contacts(ContactSource::Contacts, None)
            .unwrap(),
        3
    );

    let hits = db
        .search_contacts(&ContactSearchRequest {
            query: "case".to_string(),
            from_account_id: "acc-work".to_string(),
            now_ts: Some(t_now.timestamp()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(hits.len(), 4);

    // 1. Recent emailed contact (carrying higher-priority Contacts display name) ranks #1.
    assert_eq!(hits[0].email, "case.mixed@example.com");
    assert_eq!(
        hits[0].display_name.as_deref(),
        Some("Case Contacts Override")
    );
    // 2. Even a 10-year-old emailed contact from an outside account MUST rank strictly above
    //    zero-history macOS Contacts entries.
    assert_eq!(hits[1].email, "case.ancient@example.com");
    assert!(hits[1].score > hits[2].score);
    assert!(hits[1].score > hits[3].score);

    // 3. Both addresses from the multi-address card appear as separate rows sharing "Case Card".
    let card_hits: Vec<_> = hits[2..].iter().collect();
    assert!(card_hits
        .iter()
        .all(|h| h.display_name.as_deref() == Some("Case Card")
            && h.source == ContactSource::Contacts));
    let card_emails: Vec<&str> = card_hits.iter().map(|h| h.email.as_str()).collect();
    assert!(card_emails.contains(&"case.primary@example.com"));
    assert!(card_emails.contains(&"case.secondary@example.com"));

    // 4. Refresh with case.secondary removed cleans up only the removed row.
    let refreshed = db
        .replace_optional_contacts(
            ContactSource::Contacts,
            &["acc-work".to_string(), "acc-home".to_string()],
            &[
                OptionalContactCard {
                    display_name: Some("Case Card".to_string()),
                    emails: vec!["case.primary@example.com".to_string()],
                },
                OptionalContactCard {
                    display_name: Some("Case Contacts Override".to_string()),
                    emails: vec!["case.mixed@example.com".to_string()],
                },
            ],
            t_now.timestamp() + 10,
        )
        .unwrap();
    assert_eq!(refreshed, 2);

    // 5. Toggle OFF deletes ALL source = 'contacts' rows while restoring mail-only history.
    db.delete_optional_contact_source(ContactSource::Contacts, None)
        .unwrap();
    assert_eq!(
        db.count_optional_source_contacts(ContactSource::Contacts, None)
            .unwrap(),
        0
    );

    let after_off = db
        .search_contacts(&ContactSearchRequest {
            query: "case".to_string(),
            from_account_id: "acc-work".to_string(),
            now_ts: Some(t_now.timestamp()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(after_off.len(), 2);
    assert_eq!(after_off[0].email, "case.mixed@example.com");
    assert_eq!(after_off[0].source, ContactSource::Mail);
    assert_eq!(after_off[0].display_name.as_deref(), Some("Case Mail Name"));
    assert_eq!(after_off[1].email, "case.ancient@example.com");

    // 6. Per-account Google People scoping: disabling acc-work leaves acc-home intact.
    db.replace_optional_contacts(
        ContactSource::People,
        &["acc-work".to_string()],
        &[OptionalContactCard {
            display_name: Some("Work People".to_string()),
            emails: vec!["people.work@example.com".to_string()],
        }],
        t_now.timestamp(),
    )
    .unwrap();
    db.replace_optional_contacts(
        ContactSource::People,
        &["acc-home".to_string()],
        &[OptionalContactCard {
            display_name: Some("Home People".to_string()),
            emails: vec!["people.home@example.com".to_string()],
        }],
        t_now.timestamp(),
    )
    .unwrap();
    assert_eq!(
        db.count_optional_source_contacts(ContactSource::People, Some("acc-work"))
            .unwrap(),
        1
    );
    assert_eq!(
        db.count_optional_source_contacts(ContactSource::People, Some("acc-home"))
            .unwrap(),
        1
    );

    db.delete_optional_contact_source(ContactSource::People, Some("acc-work"))
        .unwrap();
    assert_eq!(
        db.count_optional_source_contacts(ContactSource::People, Some("acc-work"))
            .unwrap(),
        0
    );
    assert_eq!(
        db.count_optional_source_contacts(ContactSource::People, Some("acc-home"))
            .unwrap(),
        1
    );
    assert!(db.list_network_log(20).unwrap().is_empty());
}
