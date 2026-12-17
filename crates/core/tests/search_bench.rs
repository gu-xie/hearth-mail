//! Synthetic performance regression test for indexed thread sorting and FTS5 full-text search.
//!
//! Uses only synthetic `@example.com` fixtures.

use std::time::Instant;

use chrono::{Duration, TimeZone, Utc};
use hearth_core::db::ThreadQuery;
use hearth_core::{extract_searchable_body, Database};
use rusqlite::params;

#[test]
fn indexed_sort_and_fts5_search_stay_fast_on_large_mailbox() {
    let db = Database::open_in_memory().expect("open in-memory db");
    let base = Utc.with_ymd_and_hms(2026, 6, 1, 0, 0, 0).unwrap();
    let total_threads = 2_000usize;

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-bench', 'gmail', 'owner@example.com', ?1, ?1)",
            params![base.to_rfc3339()],
        )?;

        let mut insert_thread = tx.prepare(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, last_message_at, message_count,
                created_at, updated_at
             ) VALUES (?1, 'acc-bench', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 2, ?9, ?9)",
        )?;
        let mut insert_message = tx.prepare(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, to_json,
                subject, snippet, body_text, body_html, search_text, sent_at,
                has_attachments, created_at
             ) VALUES (?1, ?2, 'acc-bench', ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?10)",
        )?;

        for i in 0..total_threads {
            let ts = (base + Duration::minutes(i as i64)).to_rfc3339();
            let tid = format!("thr-{i:05}");
            let is_needle = i == 42 || i == 987 || i == 1777;
            let subject = if is_needle {
                format!("Quarterly Austin Itinerary #{i}")
            } else {
                format!("Synthetic Status Update #{i}")
            };
            let html = if is_needle {
                format!(
                    "<style>.wrapper {{ padding: 16px; }}</style><div class=\"card\">Confirmed boarding pass for Austin flight #{i}.</div>"
                )
            } else {
                format!(
                    "<style>.wrapper {{ padding: 16px; }}</style><div class=\"card\">Routine synthetic digest number {i} with standard status notes.</div>"
                )
            };
            let clean = extract_searchable_body(None, Some(&html));
            let cat = if i % 3 == 0 {
                "cat-primary"
            } else {
                "cat-updates"
            };
            let from_json = if is_needle {
                "{\"name\":\"Airline Desk\",\"email\":\"booking@airline.example.com\"}"
            } else {
                "{\"name\":\"Status Bot\",\"email\":\"bot@status.example.com\"}"
            };

            insert_thread.execute(params![
                tid,
                subject,
                &clean[..clean.len().min(120)],
                format!("[{from_json}]"),
                cat,
                if i % 5 == 0 { 1 } else { 0 },
                if is_needle { 1 } else { 0 },
                if i % 4 == 0 { 1 } else { 0 },
                ts,
            ])?;

            insert_message.execute(params![
                format!("msg-{i:05}-a"),
                tid,
                from_json,
                "[{\"email\":\"owner@example.com\"}]",
                subject,
                &clean[..clean.len().min(120)],
                Option::<String>::None,
                html,
                clean,
                ts,
                if is_needle { 1 } else { 0 },
            ])?;
        }
        drop(insert_message);
        drop(insert_thread);
        tx.commit()?;
        Ok(())
    })
    .unwrap();

    // 1. Indexed inbox page query (no temp B-tree sort).
    let t_inbox = Instant::now();
    let inbox_page = db
        .query_threads(ThreadQuery {
            account_id: Some("acc-bench"),
            category_id: Some("primary"),
            folder: Some("inbox"),
            limit: 50,
            ..Default::default()
        })
        .unwrap();
    let inbox_ms = t_inbox.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(inbox_page.len(), 50);

    // 2. Multi-term FTS5 search over 2,000 threads.
    let t_fts = Instant::now();
    let fts_hits = db
        .query_threads(ThreadQuery {
            text: Some("boarding austin"),
            limit: 50,
            ..Default::default()
        })
        .unwrap();
    let fts_ms = t_fts.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(
        fts_hits.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        vec!["thr-01777", "thr-00987", "thr-00042"]
    );

    // 3. CSS/HTML tag query returns zero false matches instantly.
    let t_css = Instant::now();
    let css_hits = db
        .query_threads(ThreadQuery {
            text: Some("wrapper padding"),
            limit: 50,
            ..Default::default()
        })
        .unwrap();
    let css_ms = t_css.elapsed().as_secs_f64() * 1000.0;
    assert!(css_hits.is_empty());

    // Generous debug-mode budget (real release timings are < 1 ms).
    assert!(
        inbox_ms < 250.0 && fts_ms < 250.0 && css_ms < 250.0,
        "unexpected latency: inbox={inbox_ms:.2}ms fts={fts_ms:.2}ms css={css_ms:.2}ms"
    );
}
