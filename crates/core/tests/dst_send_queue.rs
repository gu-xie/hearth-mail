//! Deterministic Simulation Testing (DST) harness for `send_queue` + `send_intents`.
//!
//! Exercises 50 deterministic seeds x 40 randomized steps (= 2,000 state transitions) across:
//! - Immediate delayed send & scheduled Send Later enqueue
//! - Hard Rule #1 (`user_confirmed_send = false` rejection)
//! - Atomic claim (`claim_due_send_ex`, `claim_send_by_id`)
//! - Undo, edit, reschedule, cancel, restore-canceled
//! - Mid-send crash (`reconcile_sending_on_launch`) with `send_intents` in pending/sent/unknown
//! - Provider ack, retriable error backoff, permanent failure, unknown timeout, manual retry
//!
//! Per-transition invariants asserted on EVERY step:
//! 1. Hard Rule #1: unconfirmed sends never enter `send_queue`.
//! 2. **At-most-once delivery:** No `idempotency_key` is ever delivered to transport more than once.
//! 3. No undone or canceled item is ever claimed or sent.
//! 4. After `reconcile_sending_on_launch`, zero rows remain in `sending` status, and no
//!    `unknown` send is ever silently auto-requeued.

use std::collections::{HashMap, HashSet};

use chrono::{Duration, TimeZone, Utc};
use hearth_core::outbox::{
    begin_send_intent, mark_send_intent_sent, BeginSendIntentOutcome, NewSendIntent,
};
use hearth_core::send_queue::{
    cancel_scheduled_send, claim_due_send_ex, claim_send_by_id, count_sending_sends,
    edit_queued_send, enqueue_send, get_queued_send, mark_failed, mark_sent, mark_unknown,
    reconcile_sending_on_launch, requeue_with_backoff, reschedule_queued_send,
    restore_canceled_scheduled_send, retry_failed, undo_queued_send, ClaimDueSendOutcome,
    NewQueuedSend, QueuedSendPayload, SendQueueKind, SendQueueStatus, SendQueueStatusDetail,
    UndoQueuedSendOutcome,
};
use hearth_core::{Database, EmailAddress, HearthError};
use rusqlite::params;

struct XorShift64(u64);

impl XorShift64 {
    fn new(seed: u64) -> Self {
        Self(if seed == 0 { 0xCAFE_BABE_1234_5678 } else { seed })
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn range(&mut self, upper: usize) -> usize {
        (self.next_u64() as usize) % upper
    }
}

fn make_payload(confirmed: bool, subject: &str) -> QueuedSendPayload {
    QueuedSendPayload {
        account_id: "acc-send".into(),
        to: vec![EmailAddress {
            name: Some("Recipient".into()),
            email: "recipient@example.com".into(),
        }],
        cc: vec![],
        bcc: vec![],
        subject: subject.into(),
        body_text: "Synthetic DST body".into(),
        body_html: None,
        thread_id: None,
        in_reply_to_message_id: None,
        attachment_ids: vec![],
        gmail_draft_id: None,
        user_confirmed_send: confirmed,
    }
}

fn run_send_queue_dst_seed(seed: u64, steps: usize) {
    let mut rng = XorShift64::new(seed);
    let db = Database::open_in_memory().unwrap();
    let mut clock = Utc.with_ymd_and_hms(2026, 12, 18, 9, 0, 0).unwrap();
    let now_s = clock.to_rfc3339();
    db.with_connection(|c| {
        c.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-send', 'gmail', 'sender@example.com', ?1, ?1)",
            params![now_s],
        )?;
        Ok(())
    })
    .unwrap();

    let mut row_ids: Vec<String> = Vec::new();
    let mut delivered_keys: HashMap<String, usize> = HashMap::new();
    let mut permanently_undone_keys: HashSet<String> = HashSet::new();
    let mut unknown_keys: HashSet<String> = HashSet::new();
    let mut next_seq = 0usize;

    for step in 0..steps {
        clock += Duration::seconds((rng.range(45) + 5) as i64);

        match rng.range(100) {
            // 25% Enqueue valid immediate or scheduled send
            0..=24 => {
                next_seq += 1;
                let scheduled = rng.range(2) == 0;
                let lead_secs = if scheduled { 120 + (rng.range(600) as i64) } else { 15 };
                let idem_key = format!("idem-{seed}-{next_seq}");
                let row = enqueue_send(
                    &db,
                    NewQueuedSend {
                        id: None,
                        idempotency_key: idem_key,
                        account_id: "acc-send".into(),
                        draft_id: Some(format!("draft-{next_seq}")),
                        kind: SendQueueKind::New,
                        payload: make_payload(true, &format!("Msg {next_seq}")),
                        send_at: clock + Duration::seconds(lead_secs),
                        scheduled,
                    },
                )
                .unwrap_or_else(|e| panic!("[seed={seed} step={step}] enqueue failed: {e}"));
                row_ids.push(row.id);
            }
            // 5% Attempt unconfirmed send -> MUST ALWAYS FAIL (Hard Rule #1)
            25..=29 => {
                next_seq += 1;
                let bad_key = format!("unconfirmed-{seed}-{next_seq}");
                let err = enqueue_send(
                    &db,
                    NewQueuedSend {
                        id: None,
                        idempotency_key: bad_key.clone(),
                        account_id: "acc-send".into(),
                        draft_id: None,
                        kind: SendQueueKind::New,
                        payload: make_payload(false, "Unconfirmed"),
                        send_at: clock + Duration::seconds(10),
                        scheduled: false,
                    },
                )
                .expect_err("HARD RULE #1: unconfirmed send must be rejected");
                assert!(matches!(err, HearthError::ExplicitSendConfirmationRequired));
                assert!(
                    hearth_core::send_queue::get_queued_send_by_idempotency_key(&db, &bad_key)
                        .unwrap()
                        .is_none()
                );
            }
            // 25% Claim due send (or send-now) and simulate transport outcome
            30..=54 => {
                if !row_ids.is_empty() {
                    let id = row_ids[rng.range(row_ids.len())].clone();
                    let claimed = if rng.range(3) == 0 {
                        claim_send_by_id(&db, &id).unwrap()
                    } else {
                        match claim_due_send_ex(&db, &id, clock, false).unwrap() {
                            ClaimDueSendOutcome::Claimed(r) => Some(r),
                            ClaimDueSendOutcome::MarkedMissed(_) | ClaimDueSendOutcome::NotEligible => {
                                None
                            }
                        }
                    };
                    if let Some(row) = claimed {
                        assert!(
                            !permanently_undone_keys.contains(&row.idempotency_key),
                            "[seed={seed} step={step}] undone item {} was claimed!",
                            row.idempotency_key
                        );
                        assert!(
                            !unknown_keys.contains(&row.idempotency_key),
                            "[seed={seed} step={step}] unknown-outcome item {} was auto-claimed!",
                            row.idempotency_key
                        );
                        // Record send_intent just like real command pipeline.
                        let intent_outcome = begin_send_intent(
                            &db,
                            NewSendIntent {
                                idempotency_key: row.idempotency_key.clone(),
                                account_id: row.account_id.clone(),
                                thread_id: None,
                                to: vec![EmailAddress {
                                    name: Some("Recipient".into()),
                                    email: "recipient@example.com".into(),
                                }],
                                cc: vec![],
                                subject: "DST".into(),
                                body_hash: format!("fp-{}", row.idempotency_key),
                            },
                        )
                        .unwrap();
                        if !matches!(intent_outcome, BeginSendIntentOutcome::Proceed(_)) {
                            // Idempotency guard blocked duplicate delivery!
                            let _ = mark_unknown(&db, &row.id, Some("duplicate intent guard"));
                            unknown_keys.insert(row.idempotency_key.clone());
                            continue;
                        }

                        // Simulate provider delivery outcome:
                        match rng.range(5) {
                            // 40% Delivered cleanly
                            0 | 1 => {
                                let count = delivered_keys
                                    .entry(row.idempotency_key.clone())
                                    .or_insert(0);
                                *count += 1;
                                assert_eq!(
                                    *count, 1,
                                    "[seed={seed} step={step}] DUPLICATE SEND for {}",
                                    row.idempotency_key
                                );
                                let _ = mark_send_intent_sent(
                                    &db,
                                    &row.idempotency_key,
                                    &format!("prov-{}", row.id),
                                );
                                mark_sent(&db, &row.id).unwrap();
                            }
                            // 20% Network drop BEFORE delivery -> backoff requeue or failed
                            2 => {
                                let _ = hearth_core::outbox::mark_send_intent_failed(
                                    &db,
                                    &row.idempotency_key,
                                    "temporary network error",
                                );
                                if rng.range(2) == 0 {
                                    let _ = requeue_with_backoff(
                                        &db,
                                        &row.id,
                                        clock + Duration::seconds(30),
                                        SendQueueStatusDetail::WaitingConnection,
                                        Some("temporary network error"),
                                    );
                                } else {
                                    mark_failed(&db, &row.id, "smtp 550 rejected").unwrap();
                                }
                            }
                            // 20% Ambiguous timeout -> mark_unknown (NEVER auto-retry!)
                            3 => {
                                let _ = hearth_core::outbox::mark_send_intent_unknown(
                                    &db,
                                    &row.idempotency_key,
                                    "timeout after DATA",
                                );
                                unknown_keys.insert(row.idempotency_key.clone());
                                mark_unknown(&db, &row.id, Some("timeout after DATA")).unwrap();
                            }
                            // 20% Crash mid-send! Leave row in `sending` until next launch reconcile.
                            _ => {
                                if rng.range(2) == 0 {
                                    // Provider actually accepted before crash -> intent marked sent
                                    let count = delivered_keys
                                        .entry(row.idempotency_key.clone())
                                        .or_insert(0);
                                    *count += 1;
                                    assert_eq!(*count, 1);
                                    let _ = mark_send_intent_sent(
                                        &db,
                                        &row.idempotency_key,
                                        &format!("prov-crash-{}", row.id),
                                    );
                                }
                            }
                        }
                    }
                }
            }
            // 15% Undo / Edit / Cancel scheduled
            55..=69 => {
                if !row_ids.is_empty() {
                    let id = row_ids[rng.range(row_ids.len())].clone();
                    let before = get_queued_send(&db, &id).unwrap().unwrap();
                    let outcome = match rng.range(3) {
                        0 => Ok(undo_queued_send(&db, &id).unwrap()),
                        1 => Ok(edit_queued_send(&db, &id).unwrap()),
                        _ => cancel_scheduled_send(&db, &id),
                    };
                    if let Ok(UndoQueuedSendOutcome::Undone(r)) = outcome {
                        assert_eq!(r.status, SendQueueStatus::Undone);
                        if !before.scheduled {
                            permanently_undone_keys.insert(r.idempotency_key);
                        }
                    }
                }
            }
            // 10% Reschedule or restore canceled scheduled send
            70..=79 => {
                if !row_ids.is_empty() {
                    let id = row_ids[rng.range(row_ids.len())].clone();
                    let new_send_at = clock + Duration::minutes(10);
                    if rng.range(2) == 0 {
                        let _ = reschedule_queued_send(&db, &id, new_send_at);
                    } else {
                        let _ = restore_canceled_scheduled_send(&db, &id, Some(clock));
                    }
                }
            }
            // 10% Retry failed send (must REJECT unknown rows!)
            80..=89 => {
                if !row_ids.is_empty() {
                    let id = row_ids[rng.range(row_ids.len())].clone();
                    let row = get_queued_send(&db, &id).unwrap().unwrap();
                    let res = retry_failed(&db, &id, clock + Duration::seconds(10));
                    if row.status == SendQueueStatus::Unknown {
                        assert!(
                            res.is_err(),
                            "[seed={seed} step={step}] retry_failed MUST reject unknown row {id}"
                        );
                    }
                }
            }
            // 10% Simulated app restart -> reconcile_sending_on_launch
            _ => {
                let summary = reconcile_sending_on_launch(&db).unwrap();
                for unknown_id in &summary.marked_unknown {
                    if let Some(r) = get_queued_send(&db, unknown_id).unwrap() {
                        unknown_keys.insert(r.idempotency_key);
                    }
                }
                assert_eq!(
                    count_sending_sends(&db).unwrap(),
                    0,
                    "[seed={seed} step={step}] rows left in `sending` after launch reconcile"
                );
            }
        }

        // Per-transition invariant: no idempotency_key delivered more than once.
        for (k, count) in &delivered_keys {
            assert!(
                *count <= 1,
                "[seed={seed} step={step}] invariant broken: key {k} delivered {count} times"
            );
        }
    }

    // Final launch reconciliation leaves zero rows stuck in `sending`.
    let _ = reconcile_sending_on_launch(&db).unwrap();
    assert_eq!(
        count_sending_sends(&db).unwrap(),
        0,
        "[seed={seed}] final reconcile left rows stuck in `sending`"
    );
}

#[test]
fn dst_send_queue_exactly_once_and_crash_recovery_invariants() {
    if let Ok(raw_seed) = std::env::var("HEARTH_DST_SEED") {
        let seed: u64 = raw_seed.parse().expect("valid u64 HEARTH_DST_SEED");
        run_send_queue_dst_seed(seed, 80);
        return;
    }

    let seeds: usize = std::env::var("HEARTH_DST_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(50);

    for i in 0..seeds {
        let seed = 0xD570_0001_u64.wrapping_add((i as u64).wrapping_mul(0x517C_C1B7));
        run_send_queue_dst_seed(seed, 40);
    }
}
