//! Phase 1B crate for Hearth Mail operation queue, optimistic actions, undo, and offline retry.
//!
//! HARD RULE #1: `op_queue` MUST NEVER enqueue or execute email send operations.

pub mod engine;
pub mod types;

pub use engine::OpEngine;
pub use types::{
    AccountDrainSummary, EnqueueOpRequest, MoveCategoryLearningSnapshot, OpEventSink, OpQueueItem,
    OpStatusEvent, QueueSummary, RetryPolicy, ThreadStateSnapshot, ThreadUpdatedEvent,
};

/// Backwards-compatible alias for [`OpEngine`].
pub type OpQueueService = OpEngine;

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use async_trait::async_trait;
    use chrono::{DateTime, TimeZone, Utc};
    use rusqlite::params;
    use serde_json::json;

    use hearth_core::{
        Account, Database, FetchedThread, HearthError, MailProvider, MailProviderKind, OpKind,
        OpStatus, Operation, Result, SendResult, SyncResult, UserInitiatedSend,
    };

    use super::*;

    #[derive(Debug, Default)]
    struct RecordingSink {
        thread_events: Mutex<Vec<ThreadUpdatedEvent>>,
        status_events: Mutex<Vec<OpStatusEvent>>,
    }

    impl RecordingSink {
        fn thread_events(&self) -> Vec<ThreadUpdatedEvent> {
            self.thread_events.lock().unwrap().clone()
        }

        fn status_events(&self) -> Vec<OpStatusEvent> {
            self.status_events.lock().unwrap().clone()
        }
    }

    impl OpEventSink for RecordingSink {
        fn on_thread_updated(&self, event: ThreadUpdatedEvent) {
            self.thread_events.lock().unwrap().push(event);
        }

        fn on_op_status(&self, event: OpStatusEvent) {
            self.status_events.lock().unwrap().push(event);
        }
    }

    #[derive(Debug)]
    struct FakeMailProvider {
        kind: MailProviderKind,
        fail_with: Mutex<Option<String>>,
        applied_ops: Mutex<Vec<(String, OpKind, Option<serde_json::Value>)>>,
    }

    impl FakeMailProvider {
        fn gmail() -> Self {
            Self {
                kind: MailProviderKind::Gmail,
                fail_with: Mutex::new(None),
                applied_ops: Mutex::new(Vec::new()),
            }
        }

        fn set_offline_error(&self, err: Option<&str>) {
            *self.fail_with.lock().unwrap() = err.map(ToString::to_string);
        }

        fn applied_ops(&self) -> Vec<(String, OpKind, Option<serde_json::Value>)> {
            self.applied_ops.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl MailProvider for FakeMailProvider {
        fn id(&self) -> &str {
            self.kind.as_str()
        }

        fn kind(&self) -> MailProviderKind {
            self.kind
        }

        async fn sync(&self, _account: &Account) -> Result<SyncResult> {
            Err(HearthError::NotImplemented("fake sync".into()))
        }

        async fn fetch_thread(
            &self,
            _account: &Account,
            _provider_thread_id: &str,
        ) -> Result<FetchedThread> {
            Err(HearthError::NotImplemented("fake fetch_thread".into()))
        }

        async fn apply_op(&self, _account: &Account, op: &Operation) -> Result<()> {
            if let Some(err) = self.fail_with.lock().unwrap().clone() {
                return Err(HearthError::Provider {
                    provider: self.id().to_string(),
                    message: err,
                });
            }
            self.applied_ops.lock().unwrap().push((
                op.id.clone(),
                op.kind.clone(),
                op.payload_json.clone(),
            ));
            Ok(())
        }

        async fn send_message(
            &self,
            _account: &Account,
            _req: &UserInitiatedSend,
        ) -> Result<SendResult> {
            Err(HearthError::NotImplemented("fake send_message".into()))
        }
    }

    fn seed_fixture(db: &Database) {
        let now = Utc.with_ymd_and_hms(2026, 12, 14, 12, 0, 0).unwrap().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'user1@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-outlook', 'outlook', 'user2@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (
                    'thr-1', 'acc-1', 'p-thr-1', 'Quarterly Review', 'Draft attached', '[]',
                    'cat-important', 1, 0, 0, 0, NULL, ?1, 1, ?1, ?1
                 )",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                    sent_at, is_unread, is_draft, has_attachments, created_at
                 ) VALUES (
                    'msg-1', 'thr-1', 'acc-1', 'p-msg-1', '{\"email\":\"sender@example.com\"}',
                    'Quarterly Review', 'Draft attached', ?1, 1, 0, 0, ?1
                 )",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES ('lbl-1', 'acc-1', 'Label_1', 'Follow Up', 'user', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES ('lbl-2', 'acc-1', 'Label_2', 'Finance', 'user', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (
                    'thr-outlook', 'acc-outlook', 'o-thr-1', 'Outlook Item', 'Body', '[]',
                    NULL, 1, 0, 0, 0, NULL, ?1, 1, ?1, ?1
                 )",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();
    }

    #[derive(Debug, PartialEq, Eq)]
    struct ThreadRowState {
        is_archived: bool,
        is_unread: bool,
        is_starred: bool,
        is_trashed: bool,
        category_id: Option<String>,
        sub_category_id: Option<String>,
        needs_reply: bool,
        needs_reply_source: Option<String>,
        sub_classification_source: Option<String>,
        snoozed_until: Option<String>,
        labels: Vec<String>,
    }

    fn read_thread_state(db: &Database, thread_id: &str) -> ThreadRowState {
        db.with_connection(|conn| {
            let row = conn.query_row(
                "SELECT is_archived, is_unread, is_starred, is_trashed, category_id,
                        sub_category_id, needs_reply, needs_reply_source,
                        sub_classification_source, snoozed_until
                 FROM threads WHERE id = ?1",
                params![thread_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)? != 0,
                        r.get::<_, i64>(1)? != 0,
                        r.get::<_, i64>(2)? != 0,
                        r.get::<_, i64>(3)? != 0,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, i64>(6)? != 0,
                        r.get::<_, Option<String>>(7)?,
                        r.get::<_, Option<String>>(8)?,
                        r.get::<_, Option<String>>(9)?,
                    ))
                },
            )?;
            let mut stmt = conn.prepare(
                "SELECT label_id FROM thread_labels WHERE thread_id = ?1 ORDER BY label_id ASC",
            )?;
            let label_rows = stmt.query_map(params![thread_id], |r| r.get::<_, String>(0))?;
            let mut labels = Vec::new();
            for l in label_rows {
                labels.push(l?);
            }
            Ok(ThreadRowState {
                is_archived: row.0,
                is_unread: row.1,
                is_starred: row.2,
                is_trashed: row.3,
                category_id: row.4,
                sub_category_id: row.5,
                needs_reply: row.6,
                needs_reply_source: row.7,
                sub_classification_source: row.8,
                snoozed_until: row.9,
                labels,
            })
        })
        .unwrap()
    }

    fn t(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_797_249_600 + secs, 0).unwrap()
    }

    #[test]
    fn builds_pending_non_sending_operation() {
        let db = Database::open_in_memory().unwrap();
        let service = OpQueueService::new(db);
        let op = OpQueueService::build_operation("acc-1", "thr-1", None, OpKind::Archive, None);
        assert_eq!(op.kind, OpKind::Archive);
        assert_eq!(op.status, OpStatus::Pending);
        assert_eq!(service.summary().unwrap().pending, 0);
    }

    #[test]
    fn hard_rule_rejects_send_in_op_kind_and_sqlite() {
        let parsed = serde_json::from_str::<OpKind>("\"send\"");
        assert!(parsed.is_err(), "OpKind must not deserialize 'send'");

        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let now = t(0).to_rfc3339();
        let res = db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO op_queue (
                    id, account_id, thread_id, op_kind, status, attempts, max_attempts,
                    available_at, created_at, updated_at
                 ) VALUES ('bad-op', 'acc-1', 'thr-1', 'send', 'pending', 0, 5, ?1, ?1, ?1)",
                params![now],
            )?;
            Ok(())
        });
        assert!(res.is_err(), "SQLite op_queue CHECK must reject 'send'");
    }

    #[test]
    fn optimistic_enqueue_mutates_every_op_kind_and_captures_previous_snapshot() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let sink = Arc::new(RecordingSink::default());
        let engine = OpEngine::new(db.clone()).with_event_sink(sink.clone());

        // 1. Archive -> Unarchive
        let (op_arch, thr_ev, st_ev) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: Some(json!({ "source": "keyboard_e" })),
            })
            .unwrap();
        assert_eq!(op_arch.status, OpStatus::Pending);
        assert_eq!(thr_ev.reason, "op_enqueued:archive");
        assert_eq!(st_ev.status, OpStatus::Pending);
        let payload = op_arch.payload_json.as_ref().unwrap();
        assert_eq!(payload["source"], "keyboard_e");
        assert_eq!(payload["_previous"]["is_archived"], false);
        assert_eq!(payload["_previous"]["category_id"], "cat-important");
        assert!(read_thread_state(&db, "thr-1").is_archived);

        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Unarchive,
                payload_json: None,
            })
            .unwrap();
        assert!(!read_thread_state(&db, "thr-1").is_archived);

        // 2. MarkRead (with message_id) -> MarkUnread
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: Some("msg-1".into()),
                kind: OpKind::MarkRead,
                payload_json: None,
            })
            .unwrap();
        assert!(!read_thread_state(&db, "thr-1").is_unread);
        let msg_unread: bool = db
            .with_connection(|c| {
                c.query_row(
                    "SELECT is_unread FROM messages WHERE id = 'msg-1'",
                    [],
                    |r| Ok(r.get::<_, i64>(0)? != 0),
                )
                .map_err(Into::into)
            })
            .unwrap();
        assert!(!msg_unread);

        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: Some("msg-1".into()),
                kind: OpKind::MarkUnread,
                payload_json: None,
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").is_unread);

        // 3. Star -> Unstar
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Star,
                payload_json: None,
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").is_starred);
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Unstar,
                payload_json: None,
            })
            .unwrap();
        assert!(!read_thread_state(&db, "thr-1").is_starred);

        // 4. Trash -> Untrash
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Trash,
                payload_json: None,
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").is_trashed);
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Untrash,
                payload_json: None,
            })
            .unwrap();
        assert!(!read_thread_state(&db, "thr-1").is_trashed);

        // 5. ApplyLabel -> RemoveLabel
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::ApplyLabel,
                payload_json: Some(json!({ "label_id": "lbl-1" })),
            })
            .unwrap();
        assert_eq!(read_thread_state(&db, "thr-1").labels, vec!["lbl-1"]);
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::RemoveLabel,
                payload_json: Some(json!({ "label_id": "lbl-1" })),
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").labels.is_empty());

        // 6. MoveCategory (slug resolution into Updates sub-label, local-only)
        let (op_cat, cat_ev, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": "receipts" })),
            })
            .unwrap();
        assert_eq!(op_cat.status, OpStatus::Succeeded);
        let after_cat = read_thread_state(&db, "thr-1");
        assert_eq!(after_cat.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(after_cat.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(cat_ev.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(
            op_cat.payload_json.as_ref().unwrap()["category_id"],
            "cat-receipts"
        );

        // 7. Snooze -> Unsnooze
        let snooze_until = "2026-12-20T09:00:00Z";
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Snooze,
                payload_json: Some(json!({ "snoozed_until": snooze_until })),
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").snoozed_until.is_some());

        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Unsnooze,
                payload_json: None,
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").snoozed_until.is_none());

        assert_eq!(sink.thread_events().len(), 13);
        assert_eq!(sink.status_events().len(), 13);
        // MoveCategory is local-only (immediately Succeeded), so 12 remote ops remain pending.
        assert_eq!(engine.summary().unwrap().pending, 12);
    }

    #[tokio::test]
    async fn instant_undo_while_pending_reverts_db_with_zero_remote_calls() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let sink = Arc::new(RecordingSink::default());
        let engine = OpEngine::new(db.clone()).with_event_sink(sink.clone());
        let provider = FakeMailProvider::gmail();

        let (op_arch, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            })
            .unwrap();
        let (op_lbl, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::ApplyLabel,
                payload_json: Some(json!({ "label_id": "lbl-1" })),
            })
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").is_archived);
        assert_eq!(read_thread_state(&db, "thr-1").labels, vec!["lbl-1"]);

        // Undo Archive while still pending: should NOT clobber lbl-1
        let (undone_arch, thr_ev, st_ev) = engine.undo_op(&op_arch.id).unwrap();
        assert_eq!(undone_arch.status, OpStatus::Undone);
        assert_eq!(st_ev.status, OpStatus::Undone);
        assert_eq!(thr_ev.reason, "op_undone:archive");

        let state = read_thread_state(&db, "thr-1");
        assert!(!state.is_archived);
        assert_eq!(state.labels, vec!["lbl-1"]);

        // Undo ApplyLabel while still pending
        let (undone_lbl, _, _) = engine.undo_op(&op_lbl.id).unwrap();
        assert_eq!(undone_lbl.status, OpStatus::Undone);
        assert!(read_thread_state(&db, "thr-1").labels.is_empty());

        // Drain queue: zero remote calls should happen because both ops are undone
        let processed = engine.drain_due(&provider).await.unwrap();
        assert!(processed.is_empty());
        assert!(provider.applied_ops().is_empty());
        assert_eq!(engine.summary().unwrap().pending, 0);
    }

    #[tokio::test]
    async fn compensating_undo_after_succeeded_enqueues_inverse_and_syncs_to_provider() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        // Enqueue Archive, MoveCategory, ApplyLabel, Snooze (with prior snooze = None)
        let (op_arch, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();
        let (op_cat, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::MoveCategory,
                    payload_json: Some(json!({ "category_id": "cat-receipts" })),
                },
                t(1),
            )
            .unwrap();
        let (op_lbl, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::ApplyLabel,
                    payload_json: Some(json!({ "label_id": "lbl-2" })),
                },
                t(2),
            )
            .unwrap();
        let (op_snz1, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Snooze,
                    payload_json: Some(json!({ "snoozed_until": "2026-12-20T09:00:00Z" })),
                },
                t(3),
            )
            .unwrap();
        let (op_snz2, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Snooze,
                    payload_json: Some(json!({ "snoozed_until": "2026-12-25T09:00:00Z" })),
                },
                t(4),
            )
            .unwrap();

        // MoveCategory is local-only (immediately Succeeded, never sent to provider), so 4 remote ops drain.
        let synced = engine.drain_due_at(&provider, t(5)).await.unwrap();
        assert_eq!(synced.len(), 4);
        assert!(synced.iter().all(|o| o.status == OpStatus::Succeeded));

        // Undo Snooze #2 -> compensating Snooze back to 2026-12-20T09:00:00Z
        let (comp_snz2, _, _) = engine.undo_op_at(&op_snz2.id, t(10)).unwrap();
        assert_eq!(comp_snz2.kind, OpKind::Snooze);
        assert_eq!(comp_snz2.undo_of_op_id.as_deref(), Some(op_snz2.id.as_str()));
        assert_eq!(comp_snz2.status, OpStatus::Pending);
        assert_eq!(
            read_thread_state(&db, "thr-1").snoozed_until.as_deref(),
            Some("2026-12-20T09:00:00+00:00")
        );

        // Undo Snooze #1 -> compensating Unsnooze
        let (comp_snz1, _, _) = engine.undo_op_at(&op_snz1.id, t(11)).unwrap();
        assert_eq!(comp_snz1.kind, OpKind::Unsnooze);
        assert_eq!(comp_snz1.undo_of_op_id.as_deref(), Some(op_snz1.id.as_str()));
        assert!(read_thread_state(&db, "thr-1").snoozed_until.is_none());

        // Undo Archive -> compensating Unarchive
        let (comp_arch, _, _) = engine.undo_op_at(&op_arch.id, t(12)).unwrap();
        assert_eq!(comp_arch.kind, OpKind::Unarchive);
        assert_eq!(comp_arch.undo_of_op_id.as_deref(), Some(op_arch.id.as_str()));
        assert!(!read_thread_state(&db, "thr-1").is_archived);

        // Undo MoveCategory -> instant local undo restoring cat-important with zero provider write
        let (undone_cat, cat_ev, _) = engine.undo_op_at(&op_cat.id, t(13)).unwrap();
        assert_eq!(undone_cat.kind, OpKind::MoveCategory);
        assert_eq!(undone_cat.status, OpStatus::Undone);
        assert_eq!(cat_ev.category_id.as_deref(), Some("cat-important"));
        assert_eq!(
            read_thread_state(&db, "thr-1").category_id.as_deref(),
            Some("cat-important")
        );
        assert_eq!(read_thread_state(&db, "thr-1").sub_category_id, None);

        // Undo ApplyLabel -> compensating RemoveLabel
        let (comp_lbl, _, _) = engine.undo_op_at(&op_lbl.id, t(14)).unwrap();
        assert_eq!(comp_lbl.kind, OpKind::RemoveLabel);
        assert_eq!(comp_lbl.payload_json.as_ref().unwrap()["label_id"], "lbl-2");
        assert!(read_thread_state(&db, "thr-1").labels.is_empty());

        // Drain compensating remote ops to fake provider (zero MoveCategory ops!)
        let comp_synced = engine.drain_due_at(&provider, t(15)).await.unwrap();
        assert_eq!(comp_synced.len(), 4);
        assert!(comp_synced.iter().all(|o| o.status == OpStatus::Succeeded));

        let applied = provider.applied_ops();
        assert_eq!(applied.len(), 8);
        assert!(applied.iter().all(|(_, kind, _)| *kind != OpKind::MoveCategory));
        assert_eq!(applied[4].1, OpKind::Snooze);
        assert_eq!(applied[5].1, OpKind::Unsnooze);
        assert_eq!(applied[6].1, OpKind::Unarchive);
        assert_eq!(applied[7].1, OpKind::RemoveLabel);
    }

    #[test]
    fn compensating_undo_while_in_flight_enqueues_inverse_and_reverts_local() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db.clone());

        let (op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Star,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").is_starred);

        db.with_connection(|conn| {
            conn.execute(
                "UPDATE op_queue SET status = 'in_flight' WHERE id = ?1",
                params![op.id],
            )?;
            Ok(())
        })
        .unwrap();

        let (comp, _, st_ev) = engine.undo_op_at(&op.id, t(1)).unwrap();
        assert_eq!(comp.kind, OpKind::Unstar);
        assert_eq!(comp.status, OpStatus::Pending);
        assert_eq!(comp.undo_of_op_id.as_deref(), Some(op.id.as_str()));
        assert_eq!(st_ev.status, OpStatus::Pending);
        assert!(!read_thread_state(&db, "thr-1").is_starred);
    }

    #[tokio::test]
    async fn double_undo_is_rejected_for_both_pending_and_succeeded_ops() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db);
        let provider = FakeMailProvider::gmail();

        // Pending double-undo
        let (pending_op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            })
            .unwrap();
        engine.undo_op(&pending_op.id).unwrap();
        let second_pending = engine.undo_op(&pending_op.id);
        assert!(matches!(second_pending, Err(HearthError::Unsupported(_))));

        // Succeeded double-undo
        let (succ_op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Star,
                payload_json: None,
            })
            .unwrap();
        engine.drain_due(&provider).await.unwrap();
        engine.undo_op(&succ_op.id).unwrap();
        let second_succ = engine.undo_op(&succ_op.id);
        assert!(matches!(second_succ, Err(HearthError::Unsupported(_))));
    }

    #[tokio::test]
    async fn offline_error_triggers_exponential_backoff_and_recovers_when_online() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let policy = RetryPolicy::new(4, Duration::from_secs(10), Duration::from_secs(30));
        assert_eq!(policy.delay_for_attempt(1).num_seconds(), 10);
        assert_eq!(policy.delay_for_attempt(2).num_seconds(), 20);
        assert_eq!(policy.delay_for_attempt(3).num_seconds(), 30); // capped at max_delay

        let sink = Arc::new(RecordingSink::default());
        let engine = OpEngine::new(db)
            .with_retry_policy(policy)
            .with_event_sink(sink.clone());
        let provider = FakeMailProvider::gmail();
        provider.set_offline_error(Some("network unreachable"));

        let (op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();

        // Attempt 1 fails at t=0 -> backoff 10s (available_at = t=10)
        let after_1 = engine.process_next_at(&provider, t(0)).await.unwrap().unwrap();
        assert_eq!(after_1.status, OpStatus::Pending);
        assert_eq!(after_1.attempts, 1);
        assert_eq!(after_1.available_at, t(10));
        assert!(after_1
            .last_error
            .as_deref()
            .unwrap()
            .contains("network unreachable"));

        // At t=9 (before backoff expires), skipped
        assert!(engine.process_next_at(&provider, t(9)).await.unwrap().is_none());

        // Attempt 2 fails at t=10 -> backoff 20s (available_at = t=30)
        let after_2 = engine.process_next_at(&provider, t(10)).await.unwrap().unwrap();
        assert_eq!(after_2.status, OpStatus::Pending);
        assert_eq!(after_2.attempts, 2);
        assert_eq!(after_2.available_at, t(30));

        // Still skipped at t=29
        assert!(engine.drain_due_at(&provider, t(29)).await.unwrap().is_empty());

        // Provider comes back online; at t=30 retry succeeds!
        provider.set_offline_error(None);
        let after_3 = engine.process_next_at(&provider, t(30)).await.unwrap().unwrap();
        assert_eq!(after_3.status, OpStatus::Succeeded);
        assert_eq!(after_3.attempts, 2);
        assert!(after_3.last_error.is_none());
        assert_eq!(provider.applied_ops().len(), 1);
        assert_eq!(provider.applied_ops()[0].0, op.id);

        // Verify OpStatusEvent transitions included InFlight and Succeeded
        let statuses: Vec<OpStatus> = sink
            .status_events()
            .into_iter()
            .filter(|e| e.op_id == op.id)
            .map(|e| e.status)
            .collect();
        assert_eq!(
            statuses,
            vec![
                OpStatus::Pending,  // enqueue
                OpStatus::InFlight, // attempt 1
                OpStatus::Pending,  // retry scheduled
                OpStatus::InFlight, // attempt 2
                OpStatus::Pending,  // retry scheduled
                OpStatus::InFlight, // attempt 3
                OpStatus::Succeeded,
            ]
        );
    }

    #[tokio::test]
    async fn permanent_failure_after_max_attempts_and_manual_requeue() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let policy = RetryPolicy::new(3, Duration::from_secs(5), Duration::from_secs(60));
        let engine = OpEngine::new(db).with_retry_policy(policy);
        let provider = FakeMailProvider::gmail();
        provider.set_offline_error(Some("503 service unavailable"));

        let (op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Trash,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();

        // Attempt 1 -> pending (next at t=5)
        let r1 = engine.process_next_at(&provider, t(0)).await.unwrap().unwrap();
        assert_eq!(r1.status, OpStatus::Pending);
        assert_eq!(r1.attempts, 1);

        // Attempt 2 -> pending (next at t=15)
        let r2 = engine.process_next_at(&provider, t(5)).await.unwrap().unwrap();
        assert_eq!(r2.status, OpStatus::Pending);
        assert_eq!(r2.attempts, 2);

        // Attempt 3 -> permanently failed (attempts == max_attempts == 3)
        let r3 = engine.process_next_at(&provider, t(15)).await.unwrap().unwrap();
        assert_eq!(r3.status, OpStatus::Failed);
        assert_eq!(r3.attempts, 3);
        assert!(r3
            .last_error
            .as_deref()
            .unwrap()
            .contains("503 service unavailable"));
        assert_eq!(engine.summary().unwrap().failed, 1);
        assert_eq!(engine.summary().unwrap().pending, 0);

        // Further queue draining skips permanently failed op
        assert!(engine.drain_due_at(&provider, t(100)).await.unwrap().is_empty());

        // Requeue failed op and succeed once provider recovers
        let requeued = engine.requeue_failed_op(&op.id).unwrap();
        assert_eq!(requeued.status, OpStatus::Pending);
        assert_eq!(requeued.attempts, 0);
        assert!(requeued.last_error.is_none());

        provider.set_offline_error(None);
        let done = engine.drain_due(&provider).await.unwrap();
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].status, OpStatus::Succeeded);
    }

    #[tokio::test]
    async fn lists_ops_and_isolates_by_mail_provider_kind() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db);
        let gmail_provider = FakeMailProvider::gmail();

        engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-outlook".into(),
                    thread_id: "thr-outlook".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();
        engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Star,
                    payload_json: None,
                },
                t(1),
            )
            .unwrap();

        assert_eq!(engine.list_pending_ops().unwrap().len(), 2);
        assert_eq!(engine.list_ops_for_account("acc-1").unwrap().len(), 1);
        assert_eq!(engine.list_ops_for_account("acc-outlook").unwrap().len(), 1);

        // Gmail provider processes only acc-1's Star op, leaving acc-outlook's op pending
        let processed = engine.drain_due_at(&gmail_provider, t(2)).await.unwrap();
        assert_eq!(processed.len(), 1);
        assert_eq!(processed[0].account_id, "acc-1");
        assert_eq!(engine.list_pending_ops().unwrap().len(), 1);
        assert_eq!(engine.list_pending_ops().unwrap()[0].account_id, "acc-outlook");
    }

    #[tokio::test]
    async fn compensating_undo_covers_remaining_inverse_pairs_and_null_category() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        // Add a thread with category_id = NULL and snoozed_until set, plus lbl-1 applied
        let now = t(0).to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (
                    'thr-2', 'acc-1', 'p-thr-2', 'Invoice', 'Paid', '[]',
                    NULL, 0, 1, 1, 1, '2026-12-20T09:00:00+00:00', ?1, 1, ?1, ?1
                 )",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-2', 'lbl-1')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        let ops = [
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::Unarchive,
                        payload_json: None,
                    },
                    t(1),
                )
                .unwrap()
                .0,
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::MarkUnread,
                        payload_json: None,
                    },
                    t(2),
                )
                .unwrap()
                .0,
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::Unstar,
                        payload_json: None,
                    },
                    t(3),
                )
                .unwrap()
                .0,
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::Untrash,
                        payload_json: None,
                    },
                    t(4),
                )
                .unwrap()
                .0,
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::RemoveLabel,
                        payload_json: Some(json!({ "label_id": "lbl-1" })),
                    },
                    t(5),
                )
                .unwrap()
                .0,
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::MoveCategory,
                        payload_json: Some(json!({ "category_id": "cat-receipts" })),
                    },
                    t(6),
                )
                .unwrap()
                .0,
            engine
                .enqueue_op_at(
                    EnqueueOpRequest {
                        account_id: "acc-1".into(),
                        thread_id: "thr-2".into(),
                        message_id: None,
                        kind: OpKind::Unsnooze,
                        payload_json: None,
                    },
                    t(7),
                )
                .unwrap()
                .0,
        ];

        engine.drain_due_at(&provider, t(8)).await.unwrap();

        let expected_inverses = [
            OpKind::Archive,
            OpKind::MarkRead,
            OpKind::Star,
            OpKind::Trash,
            OpKind::ApplyLabel,
            OpKind::MoveCategory,
            OpKind::Snooze,
        ];
        for (idx, op) in ops.iter().enumerate() {
            let (comp, _, _) = engine.undo_op_at(&op.id, t(10 + idx as i64)).unwrap();
            assert_eq!(comp.kind, expected_inverses[idx]);
            if op.kind == OpKind::MoveCategory {
                assert_eq!(comp.status, OpStatus::Undone);
            } else {
                assert_eq!(comp.undo_of_op_id.as_deref(), Some(op.id.as_str()));
            }
        }

        let reverted = read_thread_state(&db, "thr-2");
        assert!(reverted.is_archived);
        assert!(!reverted.is_unread);
        assert!(reverted.is_starred);
        assert!(reverted.is_trashed);
        assert!(reverted.category_id.is_none());
        assert_eq!(
            reverted.snoozed_until.as_deref(),
            Some("2026-12-20T09:00:00+00:00")
        );
        assert_eq!(reverted.labels, vec!["lbl-1"]);
    }

    #[test]
    fn rejects_invalid_payloads_and_non_failed_requeue_atomically() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db);

        // Missing label_id
        assert!(engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::ApplyLabel,
                payload_json: None,
            })
            .is_err());

        // Invalid snoozed_until timestamp
        assert!(engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Snooze,
                payload_json: Some(json!({ "snoozed_until": "not-a-timestamp" })),
            })
            .is_err());

        // Unknown category
        assert!(engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": "nonexistent-cat" })),
            })
            .is_err());

        // Non-object payload
        assert!(engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: Some(json!(["bad"])),
            })
            .is_err());

        // None of the invalid attempts should enter op_queue
        assert_eq!(engine.summary().unwrap().pending, 0);

        // Requeue on a pending op must fail
        let (pending_op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            })
            .unwrap();
        assert!(matches!(
            engine.requeue_failed_op(&pending_op.id),
            Err(HearthError::Unsupported(_))
        ));
    }

    #[tokio::test]
    async fn mark_spam_and_unmark_spam_optimistic_undo_and_compensating_ops() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        // Give thr-1 a prior category (`cat-important`) and INBOX label.
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads SET category_id = 'cat-important' WHERE id = 'thr-1'",
                [],
            )?;
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES ('acc-1:INBOX', 'acc-1', 'INBOX', 'INBOX', 'system', '2026-01-01T00:00:00Z')",
                [],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-1', 'acc-1:INBOX')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        // 1. Enqueue MarkSpam -> thread moves to cat-spam, SPAM label added, INBOX removed.
        let (spam_op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MarkSpam,
                payload_json: None,
            })
            .unwrap();
        let after_spam = read_thread_state(&db, "thr-1");
        assert_eq!(after_spam.category_id.as_deref(), Some("cat-spam"));
        assert!(!after_spam.is_archived);
        assert!(after_spam.labels.contains(&"acc-1:SPAM".to_string()));
        assert!(!after_spam.labels.contains(&"acc-1:INBOX".to_string()));

        // 2. Instant undo while pending reverts category + labels with zero remote calls.
        let (undone, _, _) = engine.undo_op(&spam_op.id).unwrap();
        assert_eq!(undone.status, OpStatus::Undone);
        let reverted = read_thread_state(&db, "thr-1");
        assert_eq!(reverted.category_id.as_deref(), Some("cat-important"));
        assert!(reverted.labels.contains(&"acc-1:INBOX".to_string()));
        assert!(!reverted.labels.contains(&"acc-1:SPAM".to_string()));
        assert!(provider.applied_ops().is_empty());

        // 3. Re-enqueue MarkSpam and drain -> succeeds remotely; undo enqueues compensating UnmarkSpam.
        let (spam_op_2, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MarkSpam,
                payload_json: None,
            })
            .unwrap();
        let drained = engine.drain_due(&provider).await.unwrap();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].status, OpStatus::Succeeded);

        let (comp_unspam, _, _) = engine.undo_op(&spam_op_2.id).unwrap();
        assert_eq!(comp_unspam.kind, OpKind::UnmarkSpam);
        assert_eq!(comp_unspam.undo_of_op_id.as_deref(), Some(spam_op_2.id.as_str()));
        let after_comp = read_thread_state(&db, "thr-1");
        assert_eq!(after_comp.category_id.as_deref(), Some("cat-important"));
        assert!(after_comp.labels.contains(&"acc-1:INBOX".to_string()));
        assert!(!after_comp.labels.contains(&"acc-1:SPAM".to_string()));

        let drained_comp = engine.drain_due(&provider).await.unwrap();
        assert_eq!(drained_comp.len(), 1);
        assert_eq!(drained_comp[0].kind, OpKind::UnmarkSpam);

        // 4. Direct UnmarkSpam on a spam thread clears cat-spam to None (returns to Inbox/Other).
        let (_, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MarkSpam,
                payload_json: None,
            })
            .unwrap();
        engine.drain_due(&provider).await.unwrap();
        let (unmark_op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::UnmarkSpam,
                payload_json: None,
            })
            .unwrap();
        let rescued = read_thread_state(&db, "thr-1");
        assert_eq!(rescued.category_id, None);
        assert!(!rescued.is_archived);
        assert!(rescued.labels.contains(&"acc-1:INBOX".to_string()));
        assert!(!rescued.labels.contains(&"acc-1:SPAM".to_string()));

        // Undoing direct UnmarkSpam restores cat-spam.
        engine.undo_op(&unmark_op.id).unwrap();
        let restored_spam = read_thread_state(&db, "thr-1");
        assert_eq!(restored_spam.category_id.as_deref(), Some("cat-spam"));
        assert!(restored_spam.labels.contains(&"acc-1:SPAM".to_string()));
    }

    fn read_classification_source(db: &Database, thread_id: &str) -> Option<String> {
        db.with_connection(|conn| {
            conn.query_row(
                "SELECT classification_source FROM threads WHERE id = ?1",
                params![thread_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .map_err(Into::into)
        })
        .unwrap()
    }

    fn seed_sibling_thread(
        db: &Database,
        thread_id: &str,
        subject: &str,
        sender: &str,
        category_id: Option<&str>,
        classification_source: Option<&str>,
        is_archived: bool,
    ) {
        seed_sibling_thread_v6(
            db,
            thread_id,
            subject,
            sender,
            category_id,
            classification_source,
            None,
            None,
            is_archived,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn seed_sibling_thread_v6(
        db: &Database,
        thread_id: &str,
        subject: &str,
        sender: &str,
        category_id: Option<&str>,
        classification_source: Option<&str>,
        sub_category_id: Option<&str>,
        sub_classification_source: Option<&str>,
        is_archived: bool,
    ) {
        let now = Utc.with_ymd_and_hms(2026, 12, 14, 12, 5, 0).unwrap().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, sub_category_id, is_unread, is_starred, is_archived, is_trashed,
                    snoozed_until, last_message_at, message_count, ai_provider_id,
                    classification_source, sub_classification_source, created_at, updated_at
                 ) VALUES (?1, 'acc-1', ?1, ?2, 'Snippet', '[]', ?3, ?4, 1, 0, ?5, 0, NULL, ?6, 1, 'jev', ?7, ?8, ?6, ?6)",
                params![
                    thread_id,
                    subject,
                    category_id,
                    sub_category_id,
                    if is_archived { 1 } else { 0 },
                    now,
                    classification_source,
                    sub_classification_source,
                ],
            )?;
            conn.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                    sent_at, is_unread, is_draft, has_attachments, created_at
                 ) VALUES (?1, ?2, 'acc-1', ?1, ?3, ?4, 'Snippet', ?5, 1, 0, 0, ?5)",
                params![
                    format!("msg-{thread_id}"),
                    thread_id,
                    format!(r#"{{"email":"{sender}"}}"#),
                    subject,
                    now
                ],
            )?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn move_category_marks_manual_learns_sender_refiles_siblings_and_undoes_while_pending() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        // Set initial Updates thread state on thr-1.
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-updates',
                     classification_source = 'gmail_category',
                     sub_category_id = 'cat-notifications',
                     sub_classification_source = 'rule'
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        seed_sibling_thread_v6(
            &db,
            "thr-sib-1",
            "Monthly Invoice #102",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-notifications"),
            Some("model"),
            false,
        );
        seed_sibling_thread_v6(
            &db,
            "thr-sib-manual",
            "Special Note",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-security"),
            Some("manual"),
            false,
        );
        seed_sibling_thread_v6(
            &db,
            "thr-sib-archived",
            "Old Invoice",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-notifications"),
            Some("model"),
            true,
        );

        let sink = Arc::new(RecordingSink::default());
        let engine = OpEngine::new(db.clone()).with_event_sink(sink.clone());

        let (op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": "receipts" })),
            })
            .unwrap();

        // Moved thread stays in cat-updates (preserving gmail_category top-level source) with manual cat-receipts sub-label.
        let moved = read_thread_state(&db, "thr-1");
        assert_eq!(moved.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(moved.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(moved.sub_classification_source.as_deref(), Some("manual"));
        assert_eq!(
            read_classification_source(&db, "thr-1").as_deref(),
            Some("gmail_category")
        );

        // Sender rule created for sender@example.com -> cat-receipts
        let rules = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].sender_key, "sender@example.com");
        assert_eq!(rules[0].category_id, "cat-receipts");

        // Non-manual inbox Updates sibling re-filed; manual & archived siblings untouched!
        let sib1 = read_thread_state(&db, "thr-sib-1");
        assert_eq!(sib1.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(sib1.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(sib1.sub_classification_source.as_deref(), Some("sender_rule"));
        let sib_manual = read_thread_state(&db, "thr-sib-manual");
        assert_eq!(sib_manual.sub_category_id.as_deref(), Some("cat-security"));
        assert_eq!(sib_manual.sub_classification_source.as_deref(), Some("manual"));
        let sib_arch = read_thread_state(&db, "thr-sib-archived");
        assert_eq!(sib_arch.sub_category_id.as_deref(), Some("cat-notifications"));

        // Payload exposes created_sender_rule & refiled_thread_ids
        let payload = op.payload_json.as_ref().unwrap();
        assert_eq!(payload["created_sender_rule"]["id"], rules[0].id);
        assert_eq!(payload["refiled_thread_ids"], json!(["thr-sib-1"]));

        // Undo restores moved thread, deletes rule, and restores sibling!
        let (undone, _, _) = engine.undo_op(&op.id).unwrap();
        assert_eq!(undone.status, OpStatus::Undone);
        let reverted = read_thread_state(&db, "thr-1");
        assert_eq!(reverted.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(reverted.sub_category_id.as_deref(), Some("cat-notifications"));
        assert_eq!(reverted.sub_classification_source.as_deref(), Some("rule"));
        assert!(db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap()
            .is_empty());
        let sib1_after = read_thread_state(&db, "thr-sib-1");
        assert_eq!(sib1_after.sub_category_id.as_deref(), Some("cat-notifications"));
        assert_eq!(sib1_after.sub_classification_source.as_deref(), Some("model"));
    }

    #[tokio::test]
    async fn move_category_undo_after_succeeded_restores_replaced_rule_and_siblings() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-updates',
                     classification_source = 'gmail_category',
                     sub_category_id = 'cat-shipping',
                     sub_classification_source = 'sender_rule'
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        seed_sibling_thread_v6(
            &db,
            "thr-sib",
            "Order #42",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-shipping"),
            Some("sender_rule"),
            false,
        );

        // Seed an existing correction rule that will be replaced by the move.
        let prior = db
            .upsert_sender_rule(&hearth_core::UpsertSenderRule {
                account_id: Some("acc-1".into()),
                sender_key: "sender@example.com".into(),
                subject_pattern: None,
                category_id: "shipping".into(),
                source: hearth_core::SenderRuleSource::Correction,
            })
            .unwrap()
            .rule;
        db.record_sender_rule_hit(&prior.id).unwrap();
        db.record_sender_rule_hit(&prior.id).unwrap();

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        let (op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::MoveCategory,
                    payload_json: Some(json!({ "category_id": "receipts" })),
                },
                t(0),
            )
            .unwrap();

        // Local-only op already succeeded with ZERO remote provider calls.
        assert_eq!(op.status, OpStatus::Succeeded);
        let drained = engine.drain_due_at(&provider, t(1)).await.unwrap();
        assert!(drained.is_empty());
        assert!(provider.applied_ops().is_empty());

        // New rule replaced the old one.
        let rules_after_move = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules_after_move.len(), 1);
        assert_eq!(rules_after_move[0].category_id, "cat-receipts");
        assert_ne!(rules_after_move[0].id, prior.id);

        // Undo restores thread sub-label + source (NOT manual!), restores prior rule verbatim
        // with hit_count = 2, and restores sibling thread, still with zero provider calls.
        let (undone_op, _, _) = engine.undo_op_at(&op.id, t(2)).unwrap();
        assert_eq!(undone_op.kind, OpKind::MoveCategory);
        assert_eq!(undone_op.status, OpStatus::Undone);
        let thr1 = read_thread_state(&db, "thr-1");
        assert_eq!(thr1.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(thr1.sub_category_id.as_deref(), Some("cat-shipping"));
        assert_eq!(thr1.sub_classification_source.as_deref(), Some("sender_rule"));
        let sib = read_thread_state(&db, "thr-sib");
        assert_eq!(sib.sub_category_id.as_deref(), Some("cat-shipping"));
        assert_eq!(sib.sub_classification_source.as_deref(), Some("sender_rule"));

        let restored_rules = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(restored_rules.len(), 1);
        assert_eq!(restored_rules[0].id, prior.id);
        assert_eq!(restored_rules[0].category_id, "cat-shipping");
        assert_eq!(restored_rules[0].hit_count, 2);
        assert!(provider.applied_ops().is_empty());
    }

    #[test]
    fn revert_move_category_sender_rule_keeps_thread_move_and_respects_opt_out_and_subject_pattern() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-updates',
                     sub_category_id = 'cat-notifications',
                     sub_classification_source = 'rule'
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        seed_sibling_thread_v6(
            &db,
            "thr-sib-inv",
            "Invoice #200",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-notifications"),
            Some("rule"),
            false,
        );
        seed_sibling_thread_v6(
            &db,
            "thr-sib-other",
            "Weekly Digest",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-notifications"),
            Some("rule"),
            false,
        );

        let engine = OpEngine::new(db.clone());

        // Move with subject_pattern only re-files matching sibling.
        let (op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({
                    "category_id": "receipts",
                    "subject_pattern": "invoice"
                })),
            })
            .unwrap();
        assert_eq!(
            read_thread_state(&db, "thr-sib-inv").sub_category_id.as_deref(),
            Some("cat-receipts")
        );
        assert_eq!(
            read_thread_state(&db, "thr-sib-other").sub_category_id.as_deref(),
            Some("cat-notifications")
        );

        // "Only this thread" reverts rule + sibling while keeping thr-1 manual in cat-receipts.
        let reverted_events = engine.revert_move_category_sender_rule(&op.id).unwrap();
        assert_eq!(reverted_events.len(), 1);
        assert_eq!(reverted_events[0].thread_id, "thr-sib-inv");
        let thr1 = read_thread_state(&db, "thr-1");
        assert_eq!(thr1.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(thr1.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(thr1.sub_classification_source.as_deref(), Some("manual"));
        assert!(db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap()
            .is_empty());
        assert_eq!(
            read_thread_state(&db, "thr-sib-inv").sub_category_id.as_deref(),
            Some("cat-notifications")
        );

        // Moving with create_sender_rule = false marks manual without creating any rule.
        engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-sib-other".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({
                    "category_id": "promotions",
                    "create_sender_rule": false
                })),
            })
            .unwrap();
        assert_eq!(
            read_thread_state(&db, "thr-sib-other").category_id.as_deref(),
            Some("cat-promotions")
        );
        assert_eq!(
            read_classification_source(&db, "thr-sib-other").as_deref(),
            Some("manual")
        );
        assert!(db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn move_category_ignores_self_account_sender_key_and_falls_back_to_counterparty() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);

        // User-initiated thread where message 0 is from acc-1's own email (user1@example.com)
        // and message 1 is the counterparty reply (partner@vendor.test).
        seed_sibling_thread(
            &db,
            "thr-self-started",
            "Project Proposal",
            "user1@example.com",
            Some("cat-notifications"),
            Some("rule"),
            false,
        );
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                    sent_at, is_unread, is_draft, has_attachments, created_at
                 ) VALUES (
                    'msg-partner-reply', 'thr-self-started', 'acc-1', 'p-partner-reply',
                    '{\"email\":\"partner@vendor.test\"}', 'Re: Project Proposal', 'Reply',
                    '2026-12-14T13:00:00Z', 1, 0, 0, '2026-12-14T13:00:00Z'
                 )",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        // Pure note-to-self thread with only the account owner's own address.
        seed_sibling_thread(
            &db,
            "thr-note-to-self",
            "Personal Reminder",
            "user1@example.com",
            Some("cat-notifications"),
            Some("rule"),
            false,
        );

        let engine = OpEngine::new(db.clone());

        // Passing the account's own email as sender_key must fall back to partner@vendor.test.
        let (op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-self-started".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({
                    "category_id": "needs-reply",
                    "sender_key": "USER1@example.com"
                })),
            })
            .unwrap();
        let rules = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].sender_key, "partner@vendor.test");
        assert_eq!(
            op.payload_json.as_ref().unwrap()["created_sender_rule"]["sender_key"],
            "partner@vendor.test"
        );

        // On a note-to-self thread, passing self email must NOT create any sender rule.
        let (self_op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-note-to-self".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({
                    "category_id": "receipts",
                    "sender_key": "user1@example.com"
                })),
            })
            .unwrap();
        assert!(self_op
            .payload_json
            .as_ref()
            .unwrap()
            .get("created_sender_rule")
            .is_none());
        let rules_after = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules_after.len(), 1);
        assert_eq!(rules_after[0].sender_key, "partner@vendor.test");
    }

    #[tokio::test]
    async fn ac11_updates_move_learns_rule_refiles_updates_siblings_only_and_undo_reverts() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        db.set_account_tab_source("acc-1", hearth_core::AccountTabSource::Gmail)
            .unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-updates',
                     classification_source = 'gmail_category',
                     sub_category_id = 'cat-notifications',
                     sub_classification_source = 'fallback'
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        // Sibling in Updates (should be re-filed to Receipts).
        seed_sibling_thread_v6(
            &db,
            "thr-upd-sib",
            "Order #900",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-notifications"),
            Some("fallback"),
            false,
        );
        // Sibling in Primary from the SAME sender (MUST NOT be pulled into Updates!).
        seed_sibling_thread_v6(
            &db,
            "thr-prim-sib",
            "Quick question",
            "sender@example.com",
            Some("cat-primary"),
            Some("gmail_category"),
            None,
            None,
            false,
        );

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        let (op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": "receipts" })),
            })
            .unwrap();
        assert_eq!(op.status, OpStatus::Succeeded);

        // Zero provider writes on drain.
        assert!(engine.drain_due(&provider).await.unwrap().is_empty());
        assert!(provider.applied_ops().is_empty());

        // Moved thread & Updates sibling updated; Primary sibling untouched.
        assert_eq!(
            read_thread_state(&db, "thr-1").sub_category_id.as_deref(),
            Some("cat-receipts")
        );
        assert_eq!(
            read_thread_state(&db, "thr-upd-sib").sub_category_id.as_deref(),
            Some("cat-receipts")
        );
        let prim = read_thread_state(&db, "thr-prim-sib");
        assert_eq!(prim.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(prim.sub_category_id, None);

        // Rule created for sender@example.com -> cat-receipts.
        let rules = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].category_id, "cat-receipts");

        // Undo reverts thread, Updates sibling, and deletes sender rule with zero provider writes.
        let (undone, _, _) = engine.undo_op(&op.id).unwrap();
        assert_eq!(undone.status, OpStatus::Undone);
        assert_eq!(
            read_thread_state(&db, "thr-1").sub_category_id.as_deref(),
            Some("cat-notifications")
        );
        assert_eq!(
            read_thread_state(&db, "thr-upd-sib").sub_category_id.as_deref(),
            Some("cat-notifications")
        );
        assert!(db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap()
            .is_empty());
        assert!(engine.drain_due(&provider).await.unwrap().is_empty());
        assert!(provider.applied_ops().is_empty());
    }

    #[tokio::test]
    async fn ac11_gmail_top_level_move_creates_no_sender_rule_and_no_provider_op() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        db.set_account_tab_source("acc-1", hearth_core::AccountTabSource::Gmail)
            .unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-updates',
                     classification_source = 'gmail_category',
                     sub_category_id = 'cat-notifications',
                     sub_classification_source = 'fallback'
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        seed_sibling_thread_v6(
            &db,
            "thr-other-from-same-sender",
            "Another message",
            "sender@example.com",
            Some("cat-updates"),
            Some("gmail_category"),
            Some("cat-notifications"),
            Some("fallback"),
            false,
        );

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        // Move top-level tab on Gmail categories-on account: updates -> primary.
        let (op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": "primary" })),
            })
            .unwrap();
        assert_eq!(op.status, OpStatus::Succeeded);

        // Local override on thr-1 ONLY, sub_category_id cleared when leaving Updates.
        let thr1 = read_thread_state(&db, "thr-1");
        assert_eq!(thr1.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(thr1.sub_category_id, None);
        assert_eq!(
            read_classification_source(&db, "thr-1").as_deref(),
            Some("manual")
        );

        // NO sender rule created and sibling NOT touched!
        assert!(db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap()
            .is_empty());
        assert!(op
            .payload_json
            .as_ref()
            .unwrap()
            .get("created_sender_rule")
            .is_none());
        let sib = read_thread_state(&db, "thr-other-from-same-sender");
        assert_eq!(sib.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(sib.sub_category_id.as_deref(), Some("cat-notifications"));

        // ZERO provider ops sent on drain!
        assert!(engine.drain_due(&provider).await.unwrap().is_empty());
        assert!(provider.applied_ops().is_empty());

        // Undo restores original Updates tab + sub-label + gmail_category source.
        let (undone, _, _) = engine.undo_op(&op.id).unwrap();
        assert_eq!(undone.status, OpStatus::Undone);
        let reverted = read_thread_state(&db, "thr-1");
        assert_eq!(reverted.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(reverted.sub_category_id.as_deref(), Some("cat-notifications"));
        assert_eq!(
            read_classification_source(&db, "thr-1").as_deref(),
            Some("gmail_category")
        );
        assert!(provider.applied_ops().is_empty());
    }

    #[tokio::test]
    async fn fallback_account_top_level_move_learns_sender_rule_locally_and_undoes() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        // acc-1 defaults to AccountTabSource::Hearth (fallback mode).
        assert_eq!(
            db.get_account_tab_source("acc-1").unwrap(),
            hearth_core::AccountTabSource::Hearth
        );
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-primary',
                     classification_source = 'fallback'
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        seed_sibling_thread_v6(
            &db,
            "thr-fb-sib",
            "Weekend deals",
            "sender@example.com",
            Some("cat-primary"),
            Some("fallback"),
            None,
            None,
            false,
        );

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        let (op, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": "promotions" })),
            })
            .unwrap();
        assert_eq!(op.status, OpStatus::Succeeded);
        assert_eq!(
            read_thread_state(&db, "thr-1").category_id.as_deref(),
            Some("cat-promotions")
        );
        assert_eq!(
            read_thread_state(&db, "thr-fb-sib").category_id.as_deref(),
            Some("cat-promotions")
        );
        let rules = db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].category_id, "cat-promotions");

        // Zero provider writes even on fallback account.
        assert!(engine.drain_due(&provider).await.unwrap().is_empty());
        assert!(provider.applied_ops().is_empty());

        // Undo restores thread, sibling, and removes rule.
        engine.undo_op(&op.id).unwrap();
        assert_eq!(
            read_thread_state(&db, "thr-1").category_id.as_deref(),
            Some("cat-primary")
        );
        assert_eq!(
            read_thread_state(&db, "thr-fb-sib").category_id.as_deref(),
            Some("cat-primary")
        );
        assert!(db
            .list_sender_rules(Some("acc-1"), Some(hearth_core::SenderRuleSource::Correction))
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn set_needs_reply_updates_flag_without_changing_tab_and_sends_zero_provider_ops() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads
                 SET category_id = 'cat-updates',
                     classification_source = 'gmail_category',
                     sub_category_id = 'cat-security',
                     sub_classification_source = 'rule',
                     needs_reply = 0,
                     needs_reply_source = NULL
                 WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let engine = OpEngine::new(db.clone());
        let provider = FakeMailProvider::gmail();

        // Flag needs_reply = true.
        let (op_on, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::SetNeedsReply,
                payload_json: Some(json!({ "needs_reply": true })),
            })
            .unwrap();
        assert_eq!(op_on.status, OpStatus::Succeeded);
        let state = read_thread_state(&db, "thr-1");
        assert!(state.needs_reply);
        assert_eq!(state.needs_reply_source.as_deref(), Some("manual"));
        // Top-level tab and Updates sub-label MUST remain untouched!
        assert_eq!(state.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(state.sub_category_id.as_deref(), Some("cat-security"));
        assert_eq!(
            read_classification_source(&db, "thr-1").as_deref(),
            Some("gmail_category")
        );
        // Zero provider writes.
        assert!(engine.drain_due(&provider).await.unwrap().is_empty());
        assert!(provider.applied_ops().is_empty());

        // Undo reverts needs_reply back to false + None source.
        let (undone, _, _) = engine.undo_op(&op_on.id).unwrap();
        assert_eq!(undone.status, OpStatus::Undone);
        let reverted = read_thread_state(&db, "thr-1");
        assert!(!reverted.needs_reply);
        assert_eq!(reverted.needs_reply_source, None);
        assert_eq!(reverted.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(reverted.sub_category_id.as_deref(), Some("cat-security"));

        // Double undo rejected cleanly.
        assert!(matches!(
            engine.undo_op(&op_on.id),
            Err(HearthError::Unsupported(_))
        ));

        // Clearing needs_reply on an allowlisted thread stamps needs_reply = false, source = manual.
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE threads SET needs_reply = 1, needs_reply_source = 'allowlist' WHERE id = 'thr-1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let (op_off, _, _) = engine
            .enqueue_op(EnqueueOpRequest {
                account_id: "acc-1".into(),
                thread_id: "thr-1".into(),
                message_id: None,
                kind: OpKind::SetNeedsReply,
                payload_json: Some(json!({ "needs_reply": false })),
            })
            .unwrap();
        let after_off = read_thread_state(&db, "thr-1");
        assert!(!after_off.needs_reply);
        assert_eq!(after_off.needs_reply_source.as_deref(), Some("manual"));

        engine.undo_op(&op_off.id).unwrap();
        let after_undo_off = read_thread_state(&db, "thr-1");
        assert!(after_undo_off.needs_reply);
        assert_eq!(
            after_undo_off.needs_reply_source.as_deref(),
            Some("allowlist")
        );
    }

    struct StructuredErrorProvider {
        kind: MailProviderKind,
        next_error: Mutex<Option<Box<dyn Fn() -> HearthError + Send + Sync>>>,
        applied: Mutex<Vec<(String, OpKind)>>,
    }

    impl StructuredErrorProvider {
        fn gmail() -> Self {
            Self {
                kind: MailProviderKind::Gmail,
                next_error: Mutex::new(None),
                applied: Mutex::new(Vec::new()),
            }
        }

        fn set_error<F>(&self, f: F)
        where
            F: Fn() -> HearthError + Send + Sync + 'static,
        {
            *self.next_error.lock().unwrap() = Some(Box::new(f));
        }

        fn clear_error(&self) {
            *self.next_error.lock().unwrap() = None;
        }
    }

    #[async_trait]
    impl MailProvider for StructuredErrorProvider {
        fn id(&self) -> &str {
            self.kind.as_str()
        }
        fn kind(&self) -> MailProviderKind {
            self.kind
        }
        async fn sync(&self, _account: &Account) -> Result<SyncResult> {
            Err(HearthError::NotImplemented("stub".into()))
        }
        async fn fetch_thread(
            &self,
            _account: &Account,
            _provider_thread_id: &str,
        ) -> Result<FetchedThread> {
            Err(HearthError::NotImplemented("stub".into()))
        }
        async fn apply_op(&self, _account: &Account, op: &Operation) -> Result<()> {
            if let Some(ref f) = *self.next_error.lock().unwrap() {
                return Err(f());
            }
            self.applied
                .lock()
                .unwrap()
                .push((op.thread_id.clone(), op.kind.clone()));
            Ok(())
        }
        async fn send_message(
            &self,
            _account: &Account,
            _req: &UserInitiatedSend,
        ) -> Result<SendResult> {
            Err(HearthError::NotImplemented("stub".into()))
        }
    }

    #[tokio::test]
    async fn rate_limited_ops_do_not_exhaust_permanent_retries_and_defer_sibling_ops() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let sink = Arc::new(RecordingSink::default());
        let engine = OpEngine::new(db.clone())
            .with_retry_policy(RetryPolicy::new(3, Duration::from_secs(1), Duration::from_secs(10)))
            .with_event_sink(sink.clone());
        let provider = StructuredErrorProvider::gmail();
        provider.set_error(|| HearthError::RateLimited {
            provider: "gmail".into(),
            retry_after_secs: 15,
            message: "403 Units per minute per user".into(),
        });

        let (op1, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();
        let (op2, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::MarkRead,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();

        // Simulate 6 consecutive rate-limit responses (> max_attempts=3): op must NEVER become Failed!
        let mut clock = t(0);
        for _ in 0..6 {
            let summary = engine
                .drain_due_for_account_at(&provider, "acc-1", clock)
                .await
                .unwrap();
            assert_eq!(summary.processed.len(), 1, "must short-circuit after first 403");
            assert_eq!(summary.failed_count, 0);
            assert!(summary.rate_limited_until.is_some());
            let refreshed1 = engine.get_op(&op1.id).unwrap();
            let refreshed2 = engine.get_op(&op2.id).unwrap();
            assert_eq!(refreshed1.status, OpStatus::Pending);
            assert_eq!(refreshed1.attempts, 0);
            assert!(refreshed2.available_at >= refreshed1.available_at);
            clock = summary.rate_limited_until.unwrap();
        }

        // Unresolved ops surfaces error_kind = RateLimited & retry_after_secs.
        let unresolved = engine.list_unresolved_ops(Some("acc-1")).unwrap();
        assert_eq!(unresolved.len(), 2);
        assert_eq!(
            unresolved[0].error_kind,
            Some(hearth_core::ProviderErrorKind::RateLimited)
        );
        assert!(unresolved[0].retry_after_secs.unwrap_or(0) >= 15);

        // Once rate limit lifts, both ops drain and succeed cleanly.
        provider.clear_error();
        let recovered = engine
            .drain_due_for_account_at(&provider, "acc-1", clock)
            .await
            .unwrap();
        assert_eq!(recovered.processed.len(), 2);
        assert!(recovered
            .processed
            .iter()
            .all(|o| o.status == OpStatus::Succeeded));
        assert!(engine.list_unresolved_ops(Some("acc-1")).unwrap().is_empty());
    }

    #[tokio::test]
    async fn crash_recovery_resets_stuck_in_flight_ops_and_auth_pause_resumes_on_reconnect() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db.clone());
        let provider = StructuredErrorProvider::gmail();

        let (op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();

        // Simulate crash while op was in_flight.
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE op_queue SET status = 'in_flight' WHERE id = ?1",
                params![op.id],
            )?;
            Ok(())
        })
        .unwrap();

        let recovered = engine.recover_in_flight_ops_at(t(5)).unwrap();
        assert_eq!(recovered, 1);
        assert_eq!(engine.get_op(&op.id).unwrap().status, OpStatus::Pending);

        // Dead auth token pauses op without permanently failing it.
        provider.set_error(|| HearthError::AuthDeadToken {
            provider: "gmail".into(),
            reason: "invalid_grant".into(),
        });
        let paused = engine
            .drain_due_for_account_at(&provider, "acc-1", t(5))
            .await
            .unwrap();
        assert!(paused.auth_dead_token_reason.is_some());
        assert_eq!(engine.get_op(&op.id).unwrap().status, OpStatus::Pending);

        // Reconnect resumes paused ops immediately and drains them to Succeeded.
        provider.clear_error();
        let resumed = engine.resume_paused_ops_for_account("acc-1", t(10)).unwrap();
        assert_eq!(resumed, 1);
        let drained = engine
            .drain_due_for_account_at(&provider, "acc-1", t(10))
            .await
            .unwrap();
        assert_eq!(drained.processed.len(), 1);
        assert_eq!(drained.processed[0].status, OpStatus::Succeeded);
    }

    #[tokio::test]
    async fn archive_and_post_sync_undo_keep_inbox_label_and_server_in_sync() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let now = t(0).to_rfc3339();
        // Seed INBOX system label on thr-1.
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES ('acc-1:INBOX', 'acc-1', 'INBOX', 'INBOX', 'system', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-1', 'acc-1:INBOX')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let engine = OpEngine::new(db.clone());
        let provider = StructuredErrorProvider::gmail();

        // Archive removes INBOX label locally and pushes Archive to server.
        let (arch_op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();
        assert!(read_thread_state(&db, "thr-1").is_archived);
        assert!(read_thread_state(&db, "thr-1").labels.is_empty());

        let d1 = engine
            .drain_due_for_account_at(&provider, "acc-1", t(2))
            .await
            .unwrap();
        assert_eq!(d1.processed[0].status, OpStatus::Succeeded);

        // Undo AFTER Archive already synced to server -> restores INBOX locally and pushes Unarchive!
        let (undo_op, _, _) = engine.undo_op_at(&arch_op.id, t(3)).unwrap();
        assert_eq!(undo_op.kind, OpKind::Unarchive);
        assert!(!read_thread_state(&db, "thr-1").is_archived);
        assert_eq!(read_thread_state(&db, "thr-1").labels, vec!["acc-1:INBOX"]);

        let d2 = engine
            .drain_due_for_account_at(&provider, "acc-1", t(4))
            .await
            .unwrap();
        assert_eq!(d2.processed[0].status, OpStatus::Succeeded);

        let applied = provider.applied.lock().unwrap().clone();
        assert_eq!(
            applied,
            vec![
                ("thr-1".to_string(), OpKind::Archive),
                ("thr-1".to_string(), OpKind::Unarchive),
            ]
        );
    }

    #[tokio::test]
    async fn retry_failed_ops_resets_failed_rows_and_reports_affected_accounts() {
        let db = Database::open_in_memory().unwrap();
        seed_fixture(&db);
        let engine = OpEngine::new(db.clone())
            .with_retry_policy(RetryPolicy::new(1, Duration::from_secs(1), Duration::from_secs(5)));
        let provider = StructuredErrorProvider::gmail();
        provider.set_error(|| HearthError::Provider {
            provider: "gmail".into(),
            message: "HTTP 500".into(),
        });

        let (op, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-1".into(),
                    thread_id: "thr-1".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                t(0),
            )
            .unwrap();
        let failed = engine
            .drain_due_for_account_at(&provider, "acc-1", t(0))
            .await
            .unwrap();
        assert_eq!(failed.failed_count, 1);
        assert_eq!(engine.get_op(&op.id).unwrap().status, OpStatus::Failed);

        let (count, accounts) = engine.retry_failed_ops_at(Some("acc-1"), None, t(5)).unwrap();
        assert_eq!(count, 1);
        assert_eq!(accounts, vec!["acc-1".to_string()]);
        assert_eq!(engine.get_op(&op.id).unwrap().status, OpStatus::Pending);

        provider.clear_error();
        let retried = engine
            .drain_due_for_account_at(&provider, "acc-1", t(5))
            .await
            .unwrap();
        assert_eq!(retried.processed.len(), 1);
        assert_eq!(retried.processed[0].status, OpStatus::Succeeded);
    }
}
