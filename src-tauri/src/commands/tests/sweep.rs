use std::sync::Arc;

use chrono::{Duration, Utc};
use hearth_core::{
    Account, CommitSweepItem, CommitSweepRequest, FetchedThread, InMemorySecretStore,
    MailProviderKind, SweepBucketKind, SweepPlanRequest, SweepRecipe, Thread, PRIMARY_CATEGORY_ID,
    PROMOTIONS_CATEGORY_ID,
};

use super::*;

fn make_state() -> (AppState, Arc<RecordingEventSink>) {
    let dir = std::env::temp_dir().join(format!("hearth-sweep-test-{}", uuid::Uuid::new_v4()));
    let secrets = Arc::new(InMemorySecretStore::new());
    let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
    let sink = Arc::new(RecordingEventSink::default());
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-1".to_string(),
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
    (state, sink)
}

fn seed_thread(state: &AppState, id: &str, category_id: &str, is_unread: bool, days_ago: i64) {
    let ts = Utc::now() - Duration::days(days_ago);
    storage::upsert_fetched_threads(
        &state.db,
        &[FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: format!("Subject {id}"),
                snippet: "Snippet".to_string(),
                participants: vec![EmailAddress {
                    name: Some("Promo".to_string()),
                    email: "news@example.com".to_string(),
                }],
                category_id: Some(category_id.to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: ts,
                message_count: 1,
                label_ids: vec![],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                decision_signals: None,
                created_at: ts,
                updated_at: ts,
            },
            messages: vec![],
            labels: vec![],
        }],
        &[],
    )
    .unwrap();
}

#[test]
fn commit_and_undo_sweep_run_restores_archive_and_unread_state() {
    let (state, sink) = make_state();
    seed_thread(&state, "t-promo-1", PROMOTIONS_CATEGORY_ID, true, 10);
    seed_thread(&state, "t-promo-2", PROMOTIONS_CATEGORY_ID, false, 12);
    seed_thread(&state, "t-keep", PRIMARY_CATEGORY_ID, true, 0);

    let plan = plan_sweep_with_state(
        &state,
        SweepPlanRequest {
            recipe: SweepRecipe::Weekly,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(plan.total_candidate_count, 2);
    assert_eq!(plan.protected_total, 1);

    let (commit, accounts) = commit_sweep_run_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        CommitSweepRequest {
            recipe: SweepRecipe::Weekly,
            scope_label: "All Inbox".to_string(),
            account_id: None,
            space_id: None,
            category_id: None,
            mark_read: true,
            items: vec![
                CommitSweepItem {
                    thread_id: "t-promo-1".to_string(),
                    account_id: "acc-1".to_string(),
                    bucket_id: SweepBucketKind::StalePromotions,
                },
                CommitSweepItem {
                    thread_id: "t-promo-2".to_string(),
                    account_id: "acc-1".to_string(),
                    bucket_id: SweepBucketKind::StalePromotions,
                },
            ],
        },
    )
    .unwrap();

    assert_eq!(commit.archived_count, 2);
    assert_eq!(commit.marked_read_count, 1);
    assert_eq!(accounts, vec!["acc-1".to_string()]);
    // Single summary event emitted for the whole batch.
    assert_eq!(sink.thread_updated.lock().unwrap().len(), 1);

    let s1 = state.db.get_sweep_thread_snapshot("t-promo-1").unwrap().unwrap();
    assert!(s1.is_archived);
    assert!(!s1.is_unread);

    let s2 = state.db.get_sweep_thread_snapshot("t-promo-2").unwrap().unwrap();
    assert!(s2.is_archived);
    assert!(!s2.is_unread);

    let runs = list_sweep_runs_with_state(&state, Some(10)).unwrap();
    assert_eq!(runs.len(), 1);
    assert!(runs[0].reverted_at.is_none());

    // Undo while ops are still pending cancels them locally with zero drain accounts.
    let (undo, drain_accounts) = undo_sweep_run_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        &commit.run.id,
    )
    .unwrap();
    assert_eq!(undo.restored_count, 2);
    assert!(drain_accounts.is_empty());
    assert!(undo.run.reverted_at.is_some());

    let s1_after = state.db.get_sweep_thread_snapshot("t-promo-1").unwrap().unwrap();
    assert!(!s1_after.is_archived);
    assert!(s1_after.is_unread);

    let s2_after = state.db.get_sweep_thread_snapshot("t-promo-2").unwrap().unwrap();
    assert!(!s2_after.is_archived);
    assert!(!s2_after.is_unread);

    // Double undo fails cleanly.
    assert!(undo_sweep_run_with_sink(
        &state,
        Arc::clone(&sink) as Arc<dyn HearthEventSink>,
        &commit.run.id,
    )
    .is_err());
}
