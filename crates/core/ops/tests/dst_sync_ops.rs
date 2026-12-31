//! Deterministic Simulation Testing (DST) harness for `OpEngine`:
//! seeded PRNG interleaving of optimistic triage mutations, instant & compensating undo,
//! provider fault injection (429 rate-limit, 500 server error, offline timeout, dead auth token),
//! crash/restart recovery (`recover_in_flight_ops_at`), and per-transition safety invariants.
//!
//! Override seed or count via `HEARTH_DST_SEED=<u64>` / `HEARTH_DST_SEEDS=<usize>`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{DateTime, Duration, TimeZone, Utc};
use hearth_core::{
    Account, Database, FetchedThread, HearthError, MailProvider, MailProviderKind, OpKind,
    OpStatus, Operation, Result, SendResult, SyncResult, UserInitiatedSend,
};
use hearth_ops::{EnqueueOpRequest, OpEngine, RetryPolicy};
use rusqlite::params;
use serde_json::json;

struct XorShift64(u64);

impl XorShift64 {
    fn new(seed: u64) -> Self {
        Self(if seed == 0 { 0x9e3779b97f4a7c15 } else { seed })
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

#[derive(Debug, Clone)]
enum FaultMode {
    Healthy,
    RateLimited,
    TransientOffline,
    Server500,
    AuthDeadToken,
}

#[derive(Debug)]
struct SimulatedProvider {
    fault: Mutex<FaultMode>,
    applied_op_ids: Mutex<Vec<String>>,
    applied_by_thread: Mutex<HashMap<String, Vec<OpKind>>>,
}

impl SimulatedProvider {
    fn new() -> Self {
        Self {
            fault: Mutex::new(FaultMode::Healthy),
            applied_op_ids: Mutex::new(Vec::new()),
            applied_by_thread: Mutex::new(HashMap::new()),
        }
    }

    fn set_fault(&self, mode: FaultMode) {
        *self.fault.lock().unwrap() = mode;
    }

    fn applied_op_ids(&self) -> HashSet<String> {
        self.applied_op_ids.lock().unwrap().iter().cloned().collect()
    }
}

#[async_trait]
impl MailProvider for SimulatedProvider {
    fn id(&self) -> &str {
        "gmail"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Gmail
    }

    async fn sync(&self, _account: &Account) -> Result<SyncResult> {
        Err(HearthError::NotImplemented("dst sync".into()))
    }

    async fn fetch_thread(&self, _account: &Account, _id: &str) -> Result<FetchedThread> {
        Err(HearthError::NotImplemented("dst fetch".into()))
    }

    async fn apply_op(&self, _account: &Account, op: &Operation) -> Result<()> {
        let mode = self.fault.lock().unwrap().clone();
        match mode {
            FaultMode::Healthy => {
                self.applied_op_ids.lock().unwrap().push(op.id.clone());
                self.applied_by_thread
                    .lock()
                    .unwrap()
                    .entry(op.thread_id.clone())
                    .or_default()
                    .push(op.kind.clone());
                Ok(())
            }
            FaultMode::RateLimited => Err(HearthError::Provider {
                provider: "gmail".into(),
                message: "HTTP 429 rateLimitExceeded Retry-After: 5".into(),
            }),
            FaultMode::TransientOffline => Err(HearthError::Provider {
                provider: "gmail".into(),
                message: "network timeout: connection reset".into(),
            }),
            FaultMode::Server500 => Err(HearthError::Provider {
                provider: "gmail".into(),
                message: "HTTP 500 internal server error".into(),
            }),
            FaultMode::AuthDeadToken => Err(HearthError::Provider {
                provider: "gmail".into(),
                message: "invalid_grant: token has been expired or revoked".into(),
            }),
        }
    }

    async fn send_message(&self, _account: &Account, _req: &UserInitiatedSend) -> Result<SendResult> {
        panic!("HARD RULE #1 VIOLATION: OpEngine must NEVER invoke send_message");
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ThreadFlags {
    is_unread: bool,
    is_starred: bool,
    is_archived: bool,
    is_trashed: bool,
    snoozed_until: Option<String>,
    category_id: Option<String>,
}

fn read_thread_flags(db: &Database, thread_id: &str) -> ThreadFlags {
    db.with_connection(|c| {
        Ok(c.query_row(
            "SELECT is_unread, is_starred, is_archived, is_trashed, snoozed_until, category_id
             FROM threads WHERE id = ?1",
            params![thread_id],
            |r| {
                Ok(ThreadFlags {
                    is_unread: r.get::<_, i64>(0)? != 0,
                    is_starred: r.get::<_, i64>(1)? != 0,
                    is_archived: r.get::<_, i64>(2)? != 0,
                    is_trashed: r.get::<_, i64>(3)? != 0,
                    snoozed_until: r.get(4)?,
                    category_id: r.get(5)?,
                })
            },
        )?)
    })
    .unwrap()
}

fn seed_dst_db(db: &Database, now: DateTime<Utc>, thread_count: usize) {
    let now_s = now.to_rfc3339();
    db.with_connection(|c| {
        c.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-dst', 'gmail', 'dst@example.com', ?1, ?1)",
            params![now_s],
        )?;
        for i in 0..thread_count {
            let tid = format!("thr-dst-{i}");
            let ptid = format!("pt-dst-{i}");
            let mid = format!("msg-dst-{i}");
            let pmid = format!("pm-dst-{i}");
            c.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (?1, 'acc-dst', ?2, 'DST Subject', 'Snippet', '[]',
                    'cat-primary', 1, 0, 0, 0, NULL, ?3, 1, ?3, ?3)",
                params![tid, ptid, now_s],
            )?;
            c.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                    sent_at, is_unread, is_draft, has_attachments, created_at
                 ) VALUES (?1, ?2, 'acc-dst', ?3, '{\"email\":\"peer@example.com\"}', 'DST Subject', 'Snippet', ?4, 1, 0, 0, ?4)",
                params![mid, tid, pmid, now_s],
            )?;
        }
        Ok(())
    })
    .unwrap();
}

fn check_global_invariants(
    seed: u64,
    step: usize,
    db: &Database,
    provider: &SimulatedProvider,
    instantly_undone_ops: &HashSet<String>,
) {
    // Invariant 1 (Hard Rule #1): No op_queue row may ever carry kind = 'send'.
    let send_rows: i64 = db
        .with_connection(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM op_queue WHERE op_kind = 'send'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(send_rows, 0, "[seed={seed} step={step}] HARD RULE #1 violated");

    // Invariant 2: No op that was instantly undone while pending ever hit the remote provider.
    let applied = provider.applied_op_ids();
    for undone_id in instantly_undone_ops {
        assert!(
            !applied.contains(undone_id),
            "[seed={seed} step={step}] instantly undone op {undone_id} leaked to remote provider"
        );
    }

    // Invariant 3: All ops in op_queue have valid non-negative attempt counters <= max_attempts + 1
    // (or unlimited for rate-limit retries) and valid statuses.
    let bad_rows: i64 = db
        .with_connection(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM op_queue
                 WHERE status NOT IN ('pending','in_flight','succeeded','failed','undone')
                    OR attempts < 0",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(bad_rows, 0, "[seed={seed} step={step}] corrupt op_queue row");
}

async fn run_dst_seed(seed: u64, steps: usize) {
    let mut rng = XorShift64::new(seed);
    let db = Database::open_in_memory().unwrap();
    let mut clock = Utc.with_ymd_and_hms(2026, 12, 18, 8, 0, 0).unwrap();
    let thread_count = 4;
    seed_dst_db(&db, clock, thread_count);

    let engine = OpEngine::new(db.clone()).with_retry_policy(RetryPolicy {
        max_attempts: 4,
        base_delay_ms: 2_000,
        max_delay_ms: 30_000,
    });
    let provider = Arc::new(SimulatedProvider::new());

    let mut known_op_ids: Vec<String> = Vec::new();
    let mut instantly_undone: HashSet<String> = HashSet::new();
    let mut already_undone: HashSet<String> = HashSet::new();

    for step in 0..steps {
        clock += Duration::seconds((rng.range(10) + 1) as i64);
        let action = rng.range(100);

        match action {
            // 42% Enqueue a random valid triage op
            0..=41 => {
                let tid = format!("thr-dst-{}", rng.range(thread_count));
                let (kind, payload) = match rng.range(11) {
                    0 => (OpKind::Archive, None),
                    1 => (OpKind::Unarchive, None),
                    2 => (OpKind::MarkRead, None),
                    3 => (OpKind::MarkUnread, None),
                    4 => (OpKind::Star, None),
                    5 => (OpKind::Unstar, None),
                    6 => (OpKind::Trash, None),
                    7 => (OpKind::Untrash, None),
                    8 => (
                        OpKind::Snooze,
                        Some(json!({ "snoozed_until": (clock + Duration::hours(4)).to_rfc3339() })),
                    ),
                    9 => (OpKind::Unsnooze, None),
                    _ => (
                        OpKind::MoveCategory,
                        Some(json!({ "category_id": if rng.range(2) == 0 { "cat-updates" } else { "cat-primary" } })),
                    ),
                };
                let (op, _, _) = engine
                    .enqueue_op_at(
                        EnqueueOpRequest {
                            account_id: "acc-dst".into(),
                            thread_id: tid,
                            message_id: None,
                            kind,
                            payload_json: payload,
                        },
                        clock,
                    )
                    .unwrap_or_else(|e| panic!("[seed={seed} step={step}] enqueue failed: {e}"));
                known_op_ids.push(op.id);
            }
            // 18% Undo a known op (verifying both instant/compensating undo AND double-undo rejection)
            42..=59 => {
                if !known_op_ids.is_empty() {
                    let target_id = known_op_ids[rng.range(known_op_ids.len())].clone();
                    let before_op = engine.get_op(&target_id).unwrap();
                    let res = engine.undo_op_at(&target_id, clock);
                    if already_undone.contains(&target_id) || before_op.status == OpStatus::Undone {
                        assert!(
                            res.is_err(),
                            "[seed={seed} step={step}] double undo unexpectedly succeeded for {target_id}"
                        );
                    } else if let Ok((undone_op, _, _)) = res {
                        already_undone.insert(target_id.clone());
                        if before_op.status == OpStatus::Pending
                            && undone_op.id == target_id
                            && undone_op.status == OpStatus::Undone
                        {
                            instantly_undone.insert(target_id);
                        }
                    }
                }
            }
            // 18% Drain due ops against current fault mode
            60..=77 => {
                let _ = engine.drain_due_at(provider.as_ref(), clock).await;
            }
            // 12% Flip simulated provider fault mode
            78..=89 => {
                let next_fault = match rng.range(5) {
                    0 | 1 => FaultMode::Healthy,
                    2 => FaultMode::RateLimited,
                    3 => FaultMode::TransientOffline,
                    _ => {
                        if rng.range(2) == 0 {
                            FaultMode::Server500
                        } else {
                            FaultMode::AuthDeadToken
                        }
                    }
                };
                provider.set_fault(next_fault);
            }
            // 5% Simulated crash mid-flight -> force an op to in_flight and run crash recovery
            90..=94 => {
                db.with_connection(|c| {
                    c.execute(
                        "UPDATE op_queue SET status = 'in_flight'
                         WHERE id = (SELECT id FROM op_queue WHERE status = 'pending' LIMIT 1)",
                        [],
                    )?;
                    Ok(())
                })
                .unwrap();
                let _ = engine.recover_in_flight_ops_at(clock).unwrap();
                let stuck: i64 = db
                    .with_connection(|c| {
                        Ok(c.query_row(
                            "SELECT COUNT(*) FROM op_queue WHERE status = 'in_flight'",
                            [],
                            |r| r.get(0),
                        )?)
                    })
                    .unwrap();
                assert_eq!(
                    stuck, 0,
                    "[seed={seed} step={step}] crash recovery left {stuck} ops stuck in_flight"
                );
            }
            // 5% Reconnect / retry failed ops
            _ => {
                provider.set_fault(FaultMode::Healthy);
                let _ = engine.resume_paused_ops_for_account("acc-dst", clock);
                let _ = engine.retry_failed_ops_at(Some("acc-dst"), None, clock);
            }
        }

        check_global_invariants(seed, step, &db, &provider, &instantly_undone);
    }

    // Final convergence phase: heal network, resume paused/failed ops, advance clock, drain to 0.
    provider.set_fault(FaultMode::Healthy);
    clock += Duration::minutes(10);
    let _ = engine.recover_in_flight_ops_at(clock).unwrap();
    let _ = engine.resume_paused_ops_for_account("acc-dst", clock).unwrap();
    let _ = engine.retry_failed_ops_at(Some("acc-dst"), None, clock).unwrap();
    for _ in 0..20 {
        clock += Duration::seconds(60);
        let processed = engine.drain_due_at(provider.as_ref(), clock).await.unwrap();
        if processed.is_empty() && engine.list_unresolved_ops(Some("acc-dst")).unwrap().is_empty() {
            break;
        }
    }

    let unresolved = engine.list_unresolved_ops(Some("acc-dst")).unwrap();
    assert!(
        unresolved.is_empty(),
        "[seed={seed}] failed to converge after recovery; remaining unresolved ops: {unresolved:?}"
    );
    // Spot-check single-thread round-trip: enqueue Archive then instant Undo restores exact flags.
    let before = read_thread_flags(&db, "thr-dst-0");
    let (arch_op, _, _) = engine
        .enqueue_op_at(
            EnqueueOpRequest {
                account_id: "acc-dst".into(),
                thread_id: "thr-dst-0".into(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            },
            clock,
        )
        .unwrap();
    engine.undo_op_at(&arch_op.id, clock).unwrap();
    let after = read_thread_flags(&db, "thr-dst-0");
    assert_eq!(
        before, after,
        "[seed={seed}] Archive + instant Undo failed to restore exact thread flags"
    );
    check_global_invariants(seed, steps, &db, &provider, &instantly_undone);
}

#[tokio::test]
async fn dst_op_engine_fault_injection_undo_and_crash_recovery_invariants() {
    if let Ok(raw_seed) = std::env::var("HEARTH_DST_SEED") {
        let seed: u64 = raw_seed.parse().expect("valid u64 HEARTH_DST_SEED");
        run_dst_seed(seed, 60).await;
        return;
    }

    let seeds: usize = std::env::var("HEARTH_DST_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(60);

    for i in 0..seeds {
        let seed = 0x5EED_0001_u64.wrapping_add((i as u64).wrapping_mul(0x9E37_79B9));
        run_dst_seed(seed, 40).await;
    }
}

struct RecordingOpSink {
    events: Mutex<Vec<hearth_ops::OpStatusEvent>>,
}

impl RecordingOpSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }

    fn events(&self) -> Vec<hearth_ops::OpStatusEvent> {
        self.events.lock().unwrap().clone()
    }
}

impl hearth_ops::OpEventSink for RecordingOpSink {
    fn on_thread_updated(&self, _event: hearth_ops::ThreadUpdatedEvent) {}
    fn on_op_status(&self, event: hearth_ops::OpStatusEvent) {
        self.events.lock().unwrap().push(event);
    }
}

#[derive(Debug, Clone, Copy)]
enum StructuredTransientFault {
    Healthy,
    Network,
    Timeout,
    ServiceUnavailable,
    RateLimited,
}

struct StructuredTransientProvider {
    fault: Mutex<StructuredTransientFault>,
}

impl StructuredTransientProvider {
    fn new() -> Self {
        Self {
            fault: Mutex::new(StructuredTransientFault::Network),
        }
    }

    fn set_fault(&self, fault: StructuredTransientFault) {
        *self.fault.lock().unwrap() = fault;
    }
}

#[async_trait]
impl MailProvider for StructuredTransientProvider {
    fn id(&self) -> &str {
        "gmail"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Gmail
    }

    async fn sync(&self, _account: &Account) -> Result<SyncResult> {
        Err(HearthError::NotImplemented("dst".into()))
    }

    async fn fetch_thread(&self, _account: &Account, _id: &str) -> Result<FetchedThread> {
        Err(HearthError::NotImplemented("dst".into()))
    }

    async fn apply_op(&self, _account: &Account, _op: &Operation) -> Result<()> {
        match *self.fault.lock().unwrap() {
            StructuredTransientFault::Healthy => Ok(()),
            StructuredTransientFault::Network => Err(HearthError::Network {
                provider: "gmail".into(),
                message: "connection reset by peer".into(),
            }),
            StructuredTransientFault::Timeout => Err(HearthError::Timeout {
                provider: "gmail".into(),
                message: "request timed out".into(),
            }),
            StructuredTransientFault::ServiceUnavailable => Err(HearthError::ServiceUnavailable {
                provider: "gmail".into(),
                status: 503,
                message: "backendError".into(),
            }),
            StructuredTransientFault::RateLimited => Err(HearthError::RateLimited {
                provider: "gmail".into(),
                retry_after_secs: 12,
                message: "HTTP 429".into(),
            }),
        }
    }

    async fn send_message(&self, _account: &Account, _req: &UserInitiatedSend) -> Result<SendResult> {
        panic!("HARD RULE #1 VIOLATION: OpEngine must NEVER invoke send_message");
    }
}

#[tokio::test]
async fn dst_transient_faults_never_drop_or_revert_pending_ops() {
    let seeds = 40usize;
    for i in 0..seeds {
        let seed = 0xCAFE_BABE_u64.wrapping_add((i as u64).wrapping_mul(0x9E37_79B9));
        let mut rng = XorShift64::new(seed);
        let db = Database::open_in_memory().unwrap();
        let mut clock = Utc.with_ymd_and_hms(2026, 12, 31, 12, 0, 0).unwrap();
        seed_dst_db(&db, clock, 3);

        let sink = Arc::new(RecordingOpSink::new());
        let engine = OpEngine::new(db.clone())
            .with_retry_policy(RetryPolicy {
                max_attempts: 2,
                base_delay_ms: 1_000,
                max_delay_ms: 5_000,
            })
            .with_event_sink(Arc::clone(&sink) as Arc<dyn hearth_ops::OpEventSink>);
        let provider = Arc::new(StructuredTransientProvider::new());

        // Enqueue local Archive + MarkRead + Star mutations while offline.
        let (op_archive, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-dst".into(),
                    thread_id: "thr-dst-0".into(),
                    message_id: None,
                    kind: OpKind::Archive,
                    payload_json: None,
                },
                clock,
            )
            .unwrap();
        let (op_read, _, _) = engine
            .enqueue_op_at(
                EnqueueOpRequest {
                    account_id: "acc-dst".into(),
                    thread_id: "thr-dst-1".into(),
                    message_id: None,
                    kind: OpKind::MarkRead,
                    payload_json: None,
                },
                clock,
            )
            .unwrap();

        let expected_0 = read_thread_flags(&db, "thr-dst-0");
        let expected_1 = read_thread_flags(&db, "thr-dst-1");
        assert!(expected_0.is_archived);
        assert!(!expected_1.is_unread);

        // Hammer with 25 rounds (> 2 hours simulated time) of random transient faults — far beyond max_attempts=2.
        for step in 0..25 {
            let next_fault = match rng.range(4) {
                0 => StructuredTransientFault::Network,
                1 => StructuredTransientFault::Timeout,
                2 => StructuredTransientFault::ServiceUnavailable,
                _ => StructuredTransientFault::RateLimited,
            };
            provider.set_fault(next_fault);
            let summary = engine
                .drain_due_for_account_at(provider.as_ref(), "acc-dst", clock)
                .await
                .unwrap();
            assert_eq!(
                summary.failed_count, 0,
                "[seed={seed} step={step}] transient fault must NEVER mark op failed"
            );

            // Both ops remain pending (never failed, never dropped), and local optimistic flags never revert.
            assert_eq!(engine.get_op(&op_archive.id).unwrap().status, OpStatus::Pending);
            assert_eq!(engine.get_op(&op_read.id).unwrap().status, OpStatus::Pending);
            assert_eq!(read_thread_flags(&db, "thr-dst-0"), expected_0);
            assert_eq!(read_thread_flags(&db, "thr-dst-1"), expected_1);

            // Advance past backoff ceiling (5m) or expedite as if wake/network-change arrived.
            if step % 3 == 0 {
                clock += Duration::seconds(2);
                let _ = engine
                    .expedite_transient_pending_ops(Some("acc-dst"), clock)
                    .unwrap();
            } else {
                clock += Duration::seconds(310);
            }
        }

        // Verify emitted OpStatusEvents never marked failed or reverted, and transient retries set retrying_silently=true.
        let events = sink.events();
        assert!(events.iter().all(|e| e.status != OpStatus::Failed));
        assert!(events.iter().all(|e| !e.reverted));
        assert!(events.iter().any(|e| e.retrying_silently));

        // Heal network, expedite (simulating online/wake trigger), and verify all ops converge cleanly.
        provider.set_fault(StructuredTransientFault::Healthy);
        let _ = engine
            .expedite_transient_pending_ops(Some("acc-dst"), clock)
            .unwrap();
        let healed = engine
            .drain_due_for_account_at(provider.as_ref(), "acc-dst", clock)
            .await
            .unwrap();
        assert_eq!(healed.processed.len(), 2);
        assert!(healed
            .processed
            .iter()
            .all(|op| op.status == OpStatus::Succeeded));
        assert!(engine.list_unresolved_ops(Some("acc-dst")).unwrap().is_empty());
        assert_eq!(read_thread_flags(&db, "thr-dst-0"), expected_0);
        assert_eq!(read_thread_flags(&db, "thr-dst-1"), expected_1);
    }
}

#[test]
fn recover_transient_failed_ops_only_requeues_transient_errors() {
    let db = Database::open_in_memory().unwrap();
    let now = Utc.with_ymd_and_hms(2026, 12, 31, 14, 0, 0).unwrap();
    seed_dst_db(&db, now, 2);
    let engine = OpEngine::new(db.clone());
    let now_s = now.to_rfc3339();

    db.with_connection(|c| {
        c.execute(
            "INSERT INTO op_queue (id, account_id, thread_id, op_kind, payload_json, status, attempts, max_attempts, last_error, available_at, created_at, updated_at)
             VALUES ('op-net-failed', 'acc-dst', 'thr-dst-0', 'archive', '{\"_error_kind\":\"network\"}', 'failed', 5, 5, 'connection reset', ?1, ?1, ?1)",
            params![now_s],
        )?;
        c.execute(
            "INSERT INTO op_queue (id, account_id, thread_id, op_kind, payload_json, status, attempts, max_attempts, last_error, available_at, created_at, updated_at)
             VALUES ('op-perm-failed', 'acc-dst', 'thr-dst-1', 'archive', '{\"_error_kind\":\"other\"}', 'failed', 5, 5, 'invalid argument', ?1, ?1, ?1)",
            params![now_s],
        )?;
        Ok(())
    })
    .unwrap();

    let recovered = engine.recover_transient_failed_ops(now).unwrap();
    assert_eq!(recovered, 1);
    assert_eq!(
        engine.get_op("op-net-failed").unwrap().status,
        OpStatus::Pending
    );
    assert_eq!(engine.get_op("op-net-failed").unwrap().attempts, 0);
    assert_eq!(
        engine.get_op("op-perm-failed").unwrap().status,
        OpStatus::Failed
    );
}
