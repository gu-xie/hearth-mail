//! Property-based tests (`proptest`) for untrusted external inputs:
//! 1. FTS5 search query compiler + live SQLite execution over arbitrary UTF-8 strings
//! 2. HTML/plain-text searchable body extraction & snippet generation
//! 3. RFC 5545 iCalendar (`.ics`) parser & video URL extractor

use chrono::{TimeZone, Utc};
use hearth_core::db::ThreadQuery;
use hearth_core::{
    build_snippet, extract_searchable_body,
    ics::{extract_video_url, parse_ics_events},
    Database,
};
use proptest::prelude::*;
use rusqlite::params;

fn seed_fts_db() -> Database {
    let db = Database::open_in_memory().unwrap();
    let now = Utc.with_ymd_and_hms(2026, 12, 18, 12, 0, 0).unwrap().to_rfc3339();
    db.with_connection(|c| {
        c.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-prop', 'gmail', 'prop@example.com', ?1, ?1)",
            params![now],
        )?;
        c.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, is_trashed,
                last_message_at, message_count, created_at, updated_at
             ) VALUES (
                'thr-prop-1', 'acc-prop', 'pt-1', 'Invoice #42 & Roadmap (Q4)', 'Shipping update',
                '[{\"email\":\"sender@example.com\"}]', 'cat-primary', 1, 0, 0, 0, ?1, 1, ?1, ?1
             )",
            params![now],
        )?;
        c.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, search_text, sent_at, is_unread, is_draft, has_attachments, created_at
             ) VALUES (
                'msg-prop-1', 'thr-prop-1', 'acc-prop', 'pm-1', '{\"email\":\"sender@example.com\"}',
                'Invoice #42 & Roadmap (Q4)', 'Shipping update',
                'Hello world! Check invoice near total.', 'Hello world! Check invoice near total.',
                ?1, 1, 0, 0, ?1
             )",
            params![now],
        )?;
        Ok(())
    })
    .unwrap();
    db
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn fts5_search_never_errors_or_panics_on_arbitrary_utf8(
        query in ".*"
    ) {
        let db = seed_fts_db();
        let res = db.query_threads(ThreadQuery {
            text: Some(&query),
            limit: 25,
            ..ThreadQuery::default()
        });
        prop_assert!(res.is_ok(), "FTS5 query failed for {:?}: {:?}", query, res.err());
    }

    #[test]
    fn fts5_search_never_errors_on_hostile_operator_syntax(
        tokens in prop::collection::vec(
            prop_oneof![
                Just("\"".to_string()),
                Just("(".to_string()),
                Just(")".to_string()),
                Just("*".to_string()),
                Just("^".to_string()),
                Just(":".to_string()),
                Just("NEAR".to_string()),
                Just("NOT".to_string()),
                Just("AND".to_string()),
                Just("OR".to_string()),
                Just("subject:foo".to_string()),
                Just("from:a@b".to_string()),
                Just("-".to_string()),
                Just("\0".to_string()),
                "[a-zA-Z0-9_@.#$%&/\\\\'-]{1,12}",
            ],
            0..12
        )
    ) {
        let query = tokens.join(" ");
        let db = seed_fts_db();
        let res = db.query_threads(ThreadQuery {
            text: Some(&query),
            limit: 25,
            ..ThreadQuery::default()
        });
        prop_assert!(res.is_ok(), "FTS5 hostile query failed for {:?}: {:?}", query, res.err());
    }

    #[test]
    fn snippet_and_searchable_body_never_panic_and_enforce_length_and_safety(
        plain in proptest::option::of(".{0,600}"),
        html in proptest::option::of(".{0,600}")
    ) {
        let searchable = extract_searchable_body(plain.as_deref(), html.as_deref());
        prop_assert!(!searchable.contains('\0'));

        let snippet = build_snippet(plain.as_deref(), html.as_deref(), None);
        prop_assert!(snippet.chars().count() <= 185, "snippet exceeded cap: {}", snippet.chars().count());
        prop_assert!(!snippet.contains('\0'));
    }

    #[test]
    fn ics_parser_and_video_url_extractor_never_panic_on_arbitrary_input(
        raw in ".{0,512}"
    ) {
        let _ = parse_ics_events(&raw);
        let _ = extract_video_url(&raw);
    }

    #[test]
    fn ics_parser_handles_mutated_vevent_blocks_without_panicking(
        summary in "[^\r\n]{0,80}",
        dtstart in "[0-9TZ:-]{0,32}",
        dtend in "[0-9TZ:-]{0,32}",
        desc in ".{0,120}",
        attendee in "[^\r\n]{0,60}"
    ) {
        let ics = format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:prop-1@example.com\r\nSUMMARY:{summary}\r\nDTSTART:{dtstart}\r\nDTEND:{dtend}\r\nDESCRIPTION:{desc}\r\nATTENDEE:{attendee}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        );
        let events = parse_ics_events(&ics);
        for ev in events {
            prop_assert!(ev.end_at >= ev.start_at || ev.is_all_day);
        }
    }
}
