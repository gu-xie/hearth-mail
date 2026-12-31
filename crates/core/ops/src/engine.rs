use std::sync::Arc;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};
use tracing::{debug, warn};
use uuid::Uuid;

use hearth_core::{
    delete_sender_rule_conn, extract_primary_sender_for_thread_conn, get_account_tab_source_conn,
    is_needs_reply_category_ref, is_spam_category_ref, is_top_level_tab_ref,
    is_updates_sub_category_ref, normalize_sender_key, refile_inbox_threads_for_sender_rule_conn,
    restore_sender_rule_conn, upsert_sender_rule_conn, Account, AccountTabSource, Database,
    HearthError, MailProvider, MailProviderKind, OpKind, OpStatus, Operation, ProviderErrorKind,
    Result, SenderRuleSource, UpsertSenderRule, CLASSIFICATION_SOURCE_FALLBACK,
    CLASSIFICATION_SOURCE_MANUAL, NEEDS_REPLY_CATEGORY_ID, NOTIFICATIONS_CATEGORY_ID,
    SPAM_CATEGORY_ID, UPDATES_CATEGORY_ID,
};

use crate::types::{
    AccountDrainSummary, EnqueueOpRequest, MoveCategoryLearningSnapshot, OpEventSink, OpQueueItem,
    OpStatusEvent, QueueSummary, RetryPolicy, ThreadStateSnapshot, ThreadUpdatedEvent,
};

const PREVIOUS_SNAPSHOT_KEY: &str = "_previous";
const INTERNAL_IS_UNDO_KEY: &str = "_is_undo";
const INTERNAL_RESTORE_SOURCE_KEY: &str = "_restore_classification_source";
const INTERNAL_ERROR_KIND_KEY: &str = "_error_kind";
const INTERNAL_RETRY_AFTER_SECS_KEY: &str = "_retry_after_secs";
const INTERNAL_RATE_LIMIT_ATTEMPTS_KEY: &str = "_rate_limit_attempts";
const INTERNAL_TRANSIENT_ATTEMPTS_KEY: &str = "_transient_attempts";

/// Base transient exponential backoff delay in seconds (5, 10, 20, 40, 80, 160, 300s).
pub const TRANSIENT_OP_BACKOFF_BASE_SECS: u64 = 5;
/// Maximum transient exponential backoff delay in seconds (5 minutes).
pub const TRANSIENT_OP_BACKOFF_MAX_SECS: u64 = 300;
/// Pause duration for ops blocked on a dead auth token until the user reconnects.
const AUTH_PAUSE_SECS: i64 = 3_600;

/// Operation queue engine providing optimistic local mutations, instant/compensating undo,
/// and deterministic offline retry backoff backed by `hearth_core::Database`.
///
/// HARD RULE #1: `op_queue` NEVER enqueues or executes email send operations.
#[derive(Clone)]
pub struct OpEngine {
    db: Database,
    retry_policy: RetryPolicy,
    event_sink: Option<Arc<dyn OpEventSink>>,
}

impl OpEngine {
    /// Creates an `OpEngine` with the default `RetryPolicy` and no event sink.
    pub fn new(db: Database) -> Self {
        Self {
            db,
            retry_policy: RetryPolicy::default(),
            event_sink: None,
        }
    }

    /// Configures the retry policy used for new operations and failure backoff.
    pub fn with_retry_policy(mut self, retry_policy: RetryPolicy) -> Self {
        self.retry_policy = retry_policy;
        self
    }

    /// Attaches an optional event sink to receive `ThreadUpdatedEvent` and `OpStatusEvent`.
    pub fn with_event_sink(mut self, sink: Arc<dyn OpEventSink>) -> Self {
        self.event_sink = Some(sink);
        self
    }

    pub fn db(&self) -> &Database {
        &self.db
    }

    pub fn retry_policy(&self) -> &RetryPolicy {
        &self.retry_policy
    }

    /// Creates an in-memory pending non-sending operation value without persisting it.
    pub fn build_operation(
        account_id: impl Into<String>,
        thread_id: impl Into<String>,
        message_id: Option<String>,
        kind: OpKind,
        payload_json: Option<Value>,
    ) -> Operation {
        let now = Utc::now();
        Operation {
            id: Uuid::new_v4().to_string(),
            account_id: account_id.into(),
            thread_id: thread_id.into(),
            message_id,
            kind,
            payload_json,
            status: OpStatus::Pending,
            attempts: 0,
            max_attempts: RetryPolicy::default().max_attempts,
            last_error: None,
            undo_of_op_id: None,
            available_at: now,
            created_at: now,
            updated_at: now,
        }
    }

    /// Atomically captures the thread's prior state under `_previous`, inserts a `pending`
    /// `Operation` into `op_queue`, and applies the optimistic local mutation to `threads` /
    /// `thread_labels`.
    pub fn enqueue_op(
        &self,
        req: EnqueueOpRequest,
    ) -> Result<(Operation, ThreadUpdatedEvent, OpStatusEvent)> {
        self.enqueue_op_at(req, Utc::now())
    }

    /// Same as [`OpEngine::enqueue_op`], using an explicit timestamp for deterministic testing.
    pub fn enqueue_op_at(
        &self,
        req: EnqueueOpRequest,
        now: DateTime<Utc>,
    ) -> Result<(Operation, ThreadUpdatedEvent, OpStatusEvent)> {
        let mut payload_map = payload_to_object(req.payload_json)?;
        validate_payload_for_kind(&req.kind, &payload_map)?;

        let op_id = Uuid::new_v4().to_string();
        let max_attempts = self.retry_policy.max_attempts.max(1);
        let now_str = format_ts(now);

        let (op, resulting_category_id, extra_thread_events) = self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;

            let mut snapshot = capture_thread_snapshot(
                &tx,
                &req.account_id,
                &req.thread_id,
                req.message_id.as_deref(),
            )?;

            let mut resolved_move_target: Option<String> = None;
            if matches!(req.kind, OpKind::MoveCategory) {
                if let Some(cat_ref) = extract_category_id(&payload_map)? {
                    let resolved = resolve_category_id(&tx, &cat_ref)?;
                    payload_map.insert("category_id".to_string(), Value::String(resolved.clone()));
                    resolved_move_target = Some(resolved);
                }
                if let Some(sub_ref) = extract_optional_sub_category_id(&payload_map)? {
                    let resolved_sub = resolve_category_id(&tx, &sub_ref)?;
                    if !is_updates_sub_category_ref(&resolved_sub) {
                        return Err(HearthError::Serialization(format!(
                            "sub_category_id '{sub_ref}' is not a valid Updates sub-label"
                        )));
                    }
                    payload_map.insert("sub_category_id".to_string(), Value::String(resolved_sub));
                }
            } else if matches!(req.kind, OpKind::Snooze) {
                let normalized_ts = extract_snoozed_until(&payload_map)?;
                payload_map.insert("snoozed_until".to_string(), Value::String(normalized_ts));
            }

            let resulting_category_id = apply_optimistic_mutation(
                &tx,
                &req.account_id,
                &req.thread_id,
                req.message_id.as_deref(),
                &req.kind,
                &payload_map,
                &now_str,
            )?;

            let mut extra_thread_events = Vec::new();
            let is_undo = payload_map
                .get(INTERNAL_IS_UNDO_KEY)
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let learning_target: Option<String> = if is_undo {
                None
            } else {
                match req.kind {
                    OpKind::MoveCategory => {
                        let requested_learn = payload_map
                            .get("create_sender_rule")
                            .or_else(|| payload_map.get("learn_sender"))
                            .and_then(Value::as_bool)
                            .unwrap_or(true);
                        if !requested_learn {
                            None
                        } else if let Some(ref target_cat) = resolved_move_target {
                            if target_cat == SPAM_CATEGORY_ID
                                || is_category_hidden(&tx, target_cat)?
                            {
                                None
                            } else if is_updates_sub_category_ref(target_cat)
                                || is_needs_reply_category_ref(target_cat)
                            {
                                // Updates sub-labels and Needs Reply always learn locally unless opted out.
                                Some(target_cat.clone())
                            } else if is_top_level_tab_ref(target_cat) {
                                // On Gmail categories-on accounts, top-level moves are local-only
                                // overrides on this thread and NEVER create sender rules (AC 11).
                                let tab_source =
                                    get_account_tab_source_conn(&tx, &req.account_id)?;
                                if tab_source == AccountTabSource::Gmail {
                                    None
                                } else {
                                    Some(target_cat.clone())
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    }
                    OpKind::SetNeedsReply => {
                        let flag = extract_needs_reply(&payload_map)?;
                        let requested_learn = payload_map
                            .get("create_sender_rule")
                            .or_else(|| payload_map.get("learn_sender"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        if flag && requested_learn {
                            Some(NEEDS_REPLY_CATEGORY_ID.to_string())
                        } else {
                            None
                        }
                    }
                    _ => None,
                }
            };

            if let Some(ref target_cat) = learning_target {
                let refile_siblings = payload_map
                    .get("refile_siblings")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let account_email: String = tx
                    .query_row(
                        "SELECT LOWER(COALESCE(email, '')) FROM accounts WHERE id = ?1",
                        params![req.account_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .unwrap_or_default();
                let explicit_sender = payload_map
                    .get("sender_key")
                    .and_then(Value::as_str)
                    .and_then(normalize_sender_key)
                    .filter(|k| account_email.is_empty() || k != &account_email);
                let sender_key = match explicit_sender {
                    Some(k) => Some(k),
                    None => extract_primary_sender_for_thread_conn(&tx, &req.thread_id)?,
                };
                let subject_pattern = payload_map
                    .get("subject_pattern")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);

                if let Some(sender_key) = sender_key {
                    let outcome = upsert_sender_rule_conn(
                        &tx,
                        &UpsertSenderRule {
                            account_id: Some(req.account_id.clone()),
                            sender_key: sender_key.clone(),
                            subject_pattern: subject_pattern.clone(),
                            category_id: target_cat.clone(),
                            source: SenderRuleSource::Correction,
                        },
                        now.timestamp(),
                    )?;

                    let refiled_siblings = if refile_siblings {
                        refile_inbox_threads_for_sender_rule_conn(
                            &tx,
                            Some(&req.account_id),
                            &sender_key,
                            subject_pattern.as_deref(),
                            target_cat,
                            Some(&req.thread_id),
                            &now_str,
                        )?
                    } else {
                        Vec::new()
                    };

                    let refiled_ids: Vec<Value> = refiled_siblings
                        .iter()
                        .map(|sib| Value::String(sib.thread_id.clone()))
                        .collect();
                    for sib in &refiled_siblings {
                        let event_cat = if is_updates_sub_category_ref(target_cat) {
                            Some(UPDATES_CATEGORY_ID.to_string())
                        } else if is_needs_reply_category_ref(target_cat) {
                            sib.previous_category_id.clone()
                        } else {
                            Some(target_cat.clone())
                        };
                        extra_thread_events.push(ThreadUpdatedEvent {
                            account_id: req.account_id.clone(),
                            thread_id: sib.thread_id.clone(),
                            category_id: event_cat,
                            reason: "sender_rule_refiled".to_string(),
                        });
                    }

                    let rule_val = serde_json::to_value(&outcome.rule)
                        .map_err(|e| HearthError::Serialization(e.to_string()))?;
                    payload_map.insert("created_sender_rule".to_string(), rule_val);
                    payload_map.insert(
                        "refiled_thread_ids".to_string(),
                        Value::Array(refiled_ids),
                    );

                    snapshot.move_category_learning = Some(MoveCategoryLearningSnapshot {
                        created_rule_id: outcome.rule.id,
                        replaced_rule: outcome.replaced_rule,
                        refiled_siblings,
                    });
                }
            }

            let snapshot_val = serde_json::to_value(&snapshot)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            payload_map.insert(PREVIOUS_SNAPSHOT_KEY.to_string(), snapshot_val);

            // AC 9 / AC 11: Category moves (non-spam) and Needs Reply flag updates stay 100% local
            // and never enqueue remote provider writes.
            let initial_status = if is_local_only_op(&req.kind, &payload_map) {
                OpStatus::Succeeded
            } else {
                OpStatus::Pending
            };

            let op = Operation {
                id: op_id.clone(),
                account_id: req.account_id.clone(),
                thread_id: req.thread_id.clone(),
                message_id: req.message_id.clone(),
                kind: req.kind.clone(),
                payload_json: Some(Value::Object(payload_map)),
                status: initial_status,
                attempts: 0,
                max_attempts,
                last_error: None,
                undo_of_op_id: None,
                available_at: now,
                created_at: now,
                updated_at: now,
            };

            insert_operation(&tx, &op)?;
            tx.commit()?;
            Ok((op, resulting_category_id, extra_thread_events))
        })?;

        let thread_event = ThreadUpdatedEvent {
            account_id: op.account_id.clone(),
            thread_id: op.thread_id.clone(),
            category_id: resulting_category_id,
            reason: format!("op_enqueued:{}", op_kind_to_str(&op.kind)),
        };
        let status_event = OpStatusEvent {
            op_id: op.id.clone(),
            account_id: op.account_id.clone(),
            thread_id: op.thread_id.clone(),
            status: op.status,
            error: None,
            kind: Some(op.kind.clone()),
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            reverted: false,
            retrying_silently: false,
        };

        self.emit_thread_updated(&thread_event);
        for sib_ev in &extra_thread_events {
            self.emit_thread_updated(sib_ev);
        }
        self.emit_op_status(&status_event);

        Ok((op, thread_event, status_event))
    }

    /// Undoes a previously enqueued operation:
    /// - If `pending` (or `failed`): atomically marks `undone` and reverts local state from `_previous` with zero remote calls.
    /// - If `succeeded` or `in_flight`: enqueues a compensating `pending` inverse op (`undo_of_op_id = Some(op_id)`) and optimistically reverts local state.
    /// - Rejects double-undo cleanly with an error.
    pub fn undo_op(&self, op_id: &str) -> Result<(Operation, ThreadUpdatedEvent, OpStatusEvent)> {
        self.undo_op_at(op_id, Utc::now())
    }

    /// Same as [`OpEngine::undo_op`], using an explicit timestamp for deterministic testing.
    pub fn undo_op_at(
        &self,
        op_id: &str,
        now: DateTime<Utc>,
    ) -> Result<(Operation, ThreadUpdatedEvent, OpStatusEvent)> {
        let now_str = format_ts(now);

        let (result_op, resulting_category_id, reason, extra_thread_events) =
            self.db.with_connection(|conn| {
                let tx = conn.unchecked_transaction()?;

                let target = load_operation(&tx, op_id)?.ok_or_else(|| {
                    HearthError::NotFound(format!("operation '{op_id}' not found"))
                })?;

                if target.status == OpStatus::Undone {
                    return Err(HearthError::Unsupported(format!(
                        "operation '{op_id}' has already been undone"
                    )));
                }

                let already_compensated: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM op_queue WHERE undo_of_op_id = ?1 AND status != 'undone')",
                    params![op_id],
                    |row| row.get(0),
                )?;
                if already_compensated {
                    return Err(HearthError::Unsupported(format!(
                        "operation '{op_id}' has already been undone"
                    )));
                }

                let previous = extract_previous_snapshot(&target)?;
                let target_is_local_only = target
                    .payload_json
                    .as_ref()
                    .and_then(Value::as_object)
                    .map(|m| is_local_only_op(&target.kind, m))
                    .unwrap_or_else(|| matches!(target.kind, OpKind::SetNeedsReply));

                match target.status {
                    OpStatus::Pending | OpStatus::Failed => {
                        let resulting_category_id =
                            revert_thread_from_snapshot(&tx, &target, &previous, &now_str)?;

                        let extra_events =
                            if matches!(target.kind, OpKind::MoveCategory | OpKind::SetNeedsReply) {
                                revert_move_category_learning(
                                    &tx,
                                    &target.account_id,
                                    previous.move_category_learning.as_ref(),
                                    &now_str,
                                )?
                            } else {
                                Vec::new()
                            };

                        tx.execute(
                            "UPDATE op_queue SET status = 'undone', updated_at = ?2 WHERE id = ?1",
                            params![target.id, now_str],
                        )?;

                        let mut updated = target;
                        updated.status = OpStatus::Undone;
                        updated.updated_at = now;

                        let reason = format!("op_undone:{}", op_kind_to_str(&updated.kind));
                        tx.commit()?;
                        Ok((updated, resulting_category_id, reason, extra_events))
                    }
                    OpStatus::Succeeded if target_is_local_only => {
                        let resulting_category_id =
                            revert_thread_from_snapshot(&tx, &target, &previous, &now_str)?;

                        let extra_events =
                            if matches!(target.kind, OpKind::MoveCategory | OpKind::SetNeedsReply) {
                                revert_move_category_learning(
                                    &tx,
                                    &target.account_id,
                                    previous.move_category_learning.as_ref(),
                                    &now_str,
                                )?
                            } else {
                                Vec::new()
                            };

                        tx.execute(
                            "UPDATE op_queue SET status = 'undone', updated_at = ?2 WHERE id = ?1",
                            params![target.id, now_str],
                        )?;

                        let mut updated = target;
                        updated.status = OpStatus::Undone;
                        updated.updated_at = now;

                        let reason = format!("op_undone:{}", op_kind_to_str(&updated.kind));
                        tx.commit()?;
                        Ok((updated, resulting_category_id, reason, extra_events))
                    }
                    OpStatus::Succeeded | OpStatus::InFlight => {
                        let (inv_kind, mut inv_payload) = build_inverse_op(&target, &previous)?;

                        let current_snapshot = capture_thread_snapshot(
                            &tx,
                            &target.account_id,
                            &target.thread_id,
                            target.message_id.as_deref(),
                        )?;
                        let current_snapshot_val = serde_json::to_value(&current_snapshot)
                            .map_err(|e| HearthError::Serialization(e.to_string()))?;
                        inv_payload
                            .insert(PREVIOUS_SNAPSHOT_KEY.to_string(), current_snapshot_val);

                        let resulting_category_id = apply_optimistic_mutation(
                            &tx,
                            &target.account_id,
                            &target.thread_id,
                            target.message_id.as_deref(),
                            &inv_kind,
                            &inv_payload,
                            &now_str,
                        )?;

                        let extra_events =
                            if matches!(target.kind, OpKind::MoveCategory | OpKind::SetNeedsReply) {
                                revert_move_category_learning(
                                    &tx,
                                    &target.account_id,
                                    previous.move_category_learning.as_ref(),
                                    &now_str,
                                )?
                            } else {
                                Vec::new()
                            };

                        let compensating_op = Operation {
                            id: Uuid::new_v4().to_string(),
                            account_id: target.account_id.clone(),
                            thread_id: target.thread_id.clone(),
                            message_id: target.message_id.clone(),
                            kind: inv_kind,
                            payload_json: Some(Value::Object(inv_payload)),
                            status: OpStatus::Pending,
                            attempts: 0,
                            max_attempts: self.retry_policy.max_attempts.max(1),
                            last_error: None,
                            undo_of_op_id: Some(target.id.clone()),
                            available_at: now,
                            created_at: now,
                            updated_at: now,
                        };

                        insert_operation(&tx, &compensating_op)?;
                        let reason = format!("op_compensated:{}", op_kind_to_str(&target.kind));
                        tx.commit()?;
                        Ok((compensating_op, resulting_category_id, reason, extra_events))
                    }
                    OpStatus::Undone => unreachable!("handled above"),
                }
            })?;

        let thread_event = ThreadUpdatedEvent {
            account_id: result_op.account_id.clone(),
            thread_id: result_op.thread_id.clone(),
            category_id: resulting_category_id,
            reason,
        };
        let status_event = OpStatusEvent {
            op_id: result_op.id.clone(),
            account_id: result_op.account_id.clone(),
            thread_id: result_op.thread_id.clone(),
            status: result_op.status,
            error: result_op.last_error.clone(),
            kind: Some(result_op.kind.clone()),
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            // User-initiated undo is signaled by `status == OpStatus::Undone`.
            // Reserve `reverted = true` strictly for automatic sync-failure rollbacks.
            reverted: false,
            retrying_silently: false,
        };

        self.emit_thread_updated(&thread_event);
        for sib_ev in &extra_thread_events {
            self.emit_thread_updated(sib_ev);
        }
        self.emit_op_status(&status_event);

        Ok((result_op, thread_event, status_event))
    }

    /// Reverts only the sender rule and sibling re-files created by a `move_category` operation,
    /// keeping the moved thread itself in its manually selected category.
    pub fn revert_move_category_sender_rule(
        &self,
        op_id: &str,
    ) -> Result<Vec<ThreadUpdatedEvent>> {
        self.revert_move_category_sender_rule_at(op_id, Utc::now())
    }

    /// Deterministic clock variant of [`OpEngine::revert_move_category_sender_rule`].
    pub fn revert_move_category_sender_rule_at(
        &self,
        op_id: &str,
        now: DateTime<Utc>,
    ) -> Result<Vec<ThreadUpdatedEvent>> {
        let now_str = format_ts(now);
        let events = self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let target = load_operation(&tx, op_id)?
                .ok_or_else(|| HearthError::NotFound(format!("operation '{op_id}' not found")))?;
            if !matches!(target.kind, OpKind::MoveCategory | OpKind::SetNeedsReply) {
                return Err(HearthError::Unsupported(format!(
                    "operation '{op_id}' is not a move_category or set_needs_reply operation"
                )));
            }
            if target.status == OpStatus::Undone {
                return Err(HearthError::Unsupported(format!(
                    "operation '{op_id}' has already been undone"
                )));
            }

            let mut previous = extract_previous_snapshot(&target)?;
            let learning = previous.move_category_learning.take();
            let extra_events = revert_move_category_learning(
                &tx,
                &target.account_id,
                learning.as_ref(),
                &now_str,
            )?;

            let mut payload_map = payload_to_object(target.payload_json)?;
            payload_map.remove("created_sender_rule");
            payload_map.remove("refiled_thread_ids");
            let snapshot_val = serde_json::to_value(&previous)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            payload_map.insert(PREVIOUS_SNAPSHOT_KEY.to_string(), snapshot_val);
            let payload_str = serde_json::to_string(&Value::Object(payload_map))
                .map_err(|e| HearthError::Serialization(e.to_string()))?;

            tx.execute(
                "UPDATE op_queue SET payload_json = ?2, updated_at = ?3 WHERE id = ?1",
                params![target.id, payload_str, now_str],
            )?;
            tx.commit()?;
            Ok(extra_events)
        })?;

        for ev in &events {
            self.emit_thread_updated(ev);
        }
        Ok(events)
    }

    /// Crash/restart recovery: resets any `op_queue` rows left in `status = 'in_flight'`
    /// back to `pending` so interrupted write-backs are safely retried on relaunch.
    pub fn recover_in_flight_ops(&self) -> Result<usize> {
        self.recover_in_flight_ops_at(Utc::now())
    }

    /// Deterministic clock variant of [`OpEngine::recover_in_flight_ops`].
    pub fn recover_in_flight_ops_at(&self, now: DateTime<Utc>) -> Result<usize> {
        let now_str = format_ts(now);
        self.db.with_connection(|conn| {
            let recovered = conn.execute(
                "UPDATE op_queue
                 SET status = 'pending',
                     available_at = ?1,
                     updated_at = ?1
                 WHERE status = 'in_flight'",
                params![now_str],
            )?;
            Ok(recovered)
        })
    }

    /// Claims and processes the next due `pending` operation matching `provider.kind()`.
    pub async fn process_next(&self, provider: &dyn MailProvider) -> Result<Option<Operation>> {
        self.process_next_at(provider, Utc::now()).await
    }

    /// Deterministic clock variant of [`OpEngine::process_next`] for testing backoff schedules.
    pub async fn process_next_at(
        &self,
        provider: &dyn MailProvider,
        now: DateTime<Utc>,
    ) -> Result<Option<Operation>> {
        self.process_next_filtered_at(provider, None, now)
            .await
            .map(|opt| opt.map(|(op, _)| op))
    }

    /// Claims and processes the next due `pending` operation for a specific `account_id`.
    pub async fn process_next_for_account(
        &self,
        provider: &dyn MailProvider,
        account_id: &str,
    ) -> Result<Option<Operation>> {
        self.process_next_for_account_at(provider, account_id, Utc::now())
            .await
    }

    /// Deterministic clock variant of [`OpEngine::process_next_for_account`].
    pub async fn process_next_for_account_at(
        &self,
        provider: &dyn MailProvider,
        account_id: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<Operation>> {
        self.process_next_filtered_at(provider, Some(account_id), now)
            .await
            .map(|opt| opt.map(|(op, _)| op))
    }

    async fn process_next_filtered_at(
        &self,
        provider: &dyn MailProvider,
        account_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<Option<(Operation, FinalizeMeta)>> {
        let provider_kind = provider.kind();
        let claimed = self.claim_next_due_op(provider_kind, account_id, now)?;
        let Some((in_flight_op, account)) = claimed else {
            return Ok(None);
        };

        self.emit_op_status(&OpStatusEvent {
            op_id: in_flight_op.id.clone(),
            account_id: in_flight_op.account_id.clone(),
            thread_id: in_flight_op.thread_id.clone(),
            status: OpStatus::InFlight,
            error: None,
            kind: Some(in_flight_op.kind.clone()),
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            reverted: false,
            retrying_silently: false,
        });

        let apply_result = provider.apply_op(&account, &in_flight_op).await;
        let (updated_op, meta) = self.finalize_op_attempt(in_flight_op, apply_result, now)?;

        self.emit_op_status(&OpStatusEvent {
            op_id: updated_op.id.clone(),
            account_id: updated_op.account_id.clone(),
            thread_id: updated_op.thread_id.clone(),
            status: updated_op.status,
            error: updated_op.last_error.clone(),
            kind: Some(updated_op.kind.clone()),
            error_kind: meta.error_kind,
            retry_after_secs: meta.retry_after_secs,
            retry_at: meta.retry_at,
            reverted: false,
            retrying_silently: meta.retrying_silently,
        });

        Ok(Some((updated_op, meta)))
    }

    /// Processes all currently due `pending` operations for `provider.kind()` in FIFO order.
    pub async fn drain_due(&self, provider: &dyn MailProvider) -> Result<Vec<Operation>> {
        self.drain_due_at(provider, Utc::now()).await
    }

    /// Deterministic clock variant of [`OpEngine::drain_due`].
    pub async fn drain_due_at(
        &self,
        provider: &dyn MailProvider,
        now: DateTime<Utc>,
    ) -> Result<Vec<Operation>> {
        let mut processed = Vec::new();
        while let Some((op, meta)) = self.process_next_filtered_at(provider, None, now).await? {
            let stop_now = meta.retrying_silently
                || matches!(
                    meta.error_kind,
                    Some(ProviderErrorKind::RateLimited | ProviderErrorKind::AuthDeadToken)
                );
            processed.push(op);
            if stop_now {
                break;
            }
        }
        Ok(processed)
    }

    /// Processes all currently due `pending` operations for a single `account_id` in FIFO order,
    /// stopping immediately on `RateLimited`, transient network/service errors, or `AuthDeadToken`
    /// so remaining ops wait cleanly without hammering a down network or burning retries.
    pub async fn drain_due_for_account(
        &self,
        provider: &dyn MailProvider,
        account_id: &str,
    ) -> Result<AccountDrainSummary> {
        self.drain_due_for_account_at(provider, account_id, Utc::now())
            .await
    }

    /// Deterministic clock variant of [`OpEngine::drain_due_for_account`].
    pub async fn drain_due_for_account_at(
        &self,
        provider: &dyn MailProvider,
        account_id: &str,
        now: DateTime<Utc>,
    ) -> Result<AccountDrainSummary> {
        let mut summary = AccountDrainSummary::default();
        while let Some((op, meta)) = self
            .process_next_filtered_at(provider, Some(account_id), now)
            .await?
        {
            if op.status == OpStatus::Failed {
                summary.failed_count += 1;
            }
            let error_kind = meta.error_kind;
            if error_kind == Some(ProviderErrorKind::RateLimited) {
                summary.rate_limited_until = meta.retry_at;
                summary.processed.push(op);
                break;
            }
            if error_kind == Some(ProviderErrorKind::AuthDeadToken) {
                summary.auth_dead_token_reason = op.last_error.clone();
                summary.processed.push(op);
                break;
            }
            if meta.retrying_silently {
                summary.processed.push(op);
                break;
            }
            summary.processed.push(op);
        }
        Ok(summary)
    }

    /// Lists unresolved (`pending`, `in_flight`, `failed`) queued operations, optionally filtered
    /// by `account_id`, ordered chronologically for UI status banners and retry controls.
    pub fn list_unresolved_ops(&self, account_id: Option<&str>) -> Result<Vec<OpQueueItem>> {
        let acct = account_id.map(str::trim).filter(|s| !s.is_empty());
        self.db.with_connection(|conn| {
            let mut ops = Vec::new();
            if let Some(aid) = acct {
                let mut stmt = conn.prepare(
                    "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                            attempts, max_attempts, last_error, undo_of_op_id, available_at,
                            created_at, updated_at
                     FROM op_queue
                     WHERE account_id = ?1 AND status IN ('pending', 'in_flight', 'failed')",
                )?;
                let rows = stmt.query_map(params![aid], map_operation_row)?;
                for row in rows {
                    ops.push(row?);
                }
            } else {
                let mut stmt = conn.prepare(
                    "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                            attempts, max_attempts, last_error, undo_of_op_id, available_at,
                            created_at, updated_at
                     FROM op_queue
                     WHERE status IN ('pending', 'in_flight', 'failed')",
                )?;
                let rows = stmt.query_map([], map_operation_row)?;
                for row in rows {
                    ops.push(row?);
                }
            }
            ops.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
            Ok(ops.into_iter().map(operation_to_queue_item).collect())
        })
    }

    /// Resets `failed` operations (or specific `op_ids` that are `failed`/`pending`) back to
    /// immediately due `pending`, returning `(requeued_count, affected_account_ids)`.
    pub fn retry_failed_ops(
        &self,
        account_id: Option<&str>,
        op_ids: Option<&[String]>,
    ) -> Result<(usize, Vec<String>)> {
        self.retry_failed_ops_at(account_id, op_ids, Utc::now())
    }

    /// Deterministic clock variant of [`OpEngine::retry_failed_ops`].
    pub fn retry_failed_ops_at(
        &self,
        account_id: Option<&str>,
        op_ids: Option<&[String]>,
        now: DateTime<Utc>,
    ) -> Result<(usize, Vec<String>)> {
        let now_str = format_ts(now);
        let acct_filter = account_id.map(str::trim).filter(|s| !s.is_empty());
        let id_filter: Option<std::collections::HashSet<&str>> = op_ids
            .filter(|ids| !ids.is_empty())
            .map(|ids| ids.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect());

        let updated_ops = self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut stmt = tx.prepare(
                "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                        attempts, max_attempts, last_error, undo_of_op_id, available_at,
                        created_at, updated_at
                 FROM op_queue
                 WHERE status IN ('failed', 'pending')",
            )?;
            let rows = stmt.query_map([], map_operation_row)?;
            let mut targets = Vec::new();
            for row in rows {
                let op = row?;
                if let Some(aid) = acct_filter {
                    if op.account_id != aid {
                        continue;
                    }
                }
                if let Some(ref ids) = id_filter {
                    if !ids.contains(op.id.as_str()) {
                        continue;
                    }
                } else if op.status != OpStatus::Failed {
                    continue;
                }
                targets.push(op);
            }
            drop(stmt);

            let mut requeued = Vec::with_capacity(targets.len());
            for mut op in targets {
                let cleaned_payload = clear_internal_error_metadata(op.payload_json.clone());
                let payload_str = cleaned_payload
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                tx.execute(
                    "UPDATE op_queue
                     SET status = 'pending',
                         attempts = 0,
                         last_error = NULL,
                         payload_json = ?2,
                         available_at = ?3,
                         updated_at = ?3
                     WHERE id = ?1",
                    params![op.id, payload_str, now_str],
                )?;
                op.status = OpStatus::Pending;
                op.attempts = 0;
                op.last_error = None;
                op.payload_json = cleaned_payload;
                op.available_at = now;
                op.updated_at = now;
                requeued.push(op);
            }
            tx.commit()?;
            Ok(requeued)
        })?;

        let mut account_ids = Vec::new();
        for op in &updated_ops {
            if !account_ids.contains(&op.account_id) {
                account_ids.push(op.account_id.clone());
            }
            self.emit_op_status(&OpStatusEvent {
                op_id: op.id.clone(),
                account_id: op.account_id.clone(),
                thread_id: op.thread_id.clone(),
                status: OpStatus::Pending,
                error: None,
                kind: Some(op.kind.clone()),
                error_kind: None,
                retry_after_secs: None,
                retry_at: None,
                reverted: false,
                retrying_silently: false,
            });
        }
        Ok((updated_ops.len(), account_ids))
    }

    /// Resumes any `pending` or `failed` ops paused by auth errors for `account_id` after Reconnect.
    pub fn resume_paused_ops_for_account(
        &self,
        account_id: &str,
        now: DateTime<Utc>,
    ) -> Result<usize> {
        let now_str = format_ts(now);
        let resumed = self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut stmt = tx.prepare(
                "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                        attempts, max_attempts, last_error, undo_of_op_id, available_at,
                        created_at, updated_at
                 FROM op_queue
                 WHERE account_id = ?1 AND status IN ('pending', 'failed')",
            )?;
            let rows = stmt.query_map(params![account_id], map_operation_row)?;
            let mut targets = Vec::new();
            for row in rows {
                let op = row?;
                let kind = extract_internal_error_kind(&op.payload_json);
                if op.status == OpStatus::Failed
                    || kind == Some(ProviderErrorKind::AuthDeadToken)
                    || op.available_at > now
                {
                    targets.push(op);
                }
            }
            drop(stmt);

            let mut out = Vec::with_capacity(targets.len());
            for mut op in targets {
                let cleaned_payload = clear_internal_error_metadata(op.payload_json.clone());
                let payload_str = cleaned_payload
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                tx.execute(
                    "UPDATE op_queue
                     SET status = 'pending',
                         attempts = 0,
                         last_error = NULL,
                         payload_json = ?2,
                         available_at = ?3,
                         updated_at = ?3
                     WHERE id = ?1",
                    params![op.id, payload_str, now_str],
                )?;
                op.status = OpStatus::Pending;
                op.attempts = 0;
                op.last_error = None;
                op.payload_json = cleaned_payload;
                op.available_at = now;
                op.updated_at = now;
                out.push(op);
            }
            tx.commit()?;
            Ok(out)
        })?;

        for op in &resumed {
            self.emit_op_status(&OpStatusEvent {
                op_id: op.id.clone(),
                account_id: op.account_id.clone(),
                thread_id: op.thread_id.clone(),
                status: OpStatus::Pending,
                error: None,
                kind: Some(op.kind.clone()),
                error_kind: None,
                retry_after_secs: None,
                retry_at: None,
                reverted: false,
                retrying_silently: false,
            });
        }
        Ok(resumed.len())
    }

    /// Pulls `available_at = now` for all `pending` operations (excluding auth-paused ops) so
    /// immediate recovery triggers (network reachable, OS wake, window focus, token refresh)
    /// drain pending local mutations without waiting for their backoff timer.
    pub fn expedite_transient_pending_ops(
        &self,
        account_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<usize> {
        let now_str = format_ts(now);
        let acct_filter = account_id.map(str::trim).filter(|s| !s.is_empty());
        self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let ops: Vec<Operation> = if let Some(aid) = acct_filter {
                let mut stmt = tx.prepare(
                    "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                            attempts, max_attempts, last_error, undo_of_op_id, available_at,
                            created_at, updated_at
                     FROM op_queue
                     WHERE status = 'pending' AND account_id = ?1",
                )?;
                let rows = stmt.query_map(params![aid], map_operation_row)?;
                rows.collect::<std::result::Result<Vec<_>, _>>()?
            } else {
                let mut stmt = tx.prepare(
                    "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                            attempts, max_attempts, last_error, undo_of_op_id, available_at,
                            created_at, updated_at
                     FROM op_queue
                     WHERE status = 'pending'",
                )?;
                let rows = stmt.query_map([], map_operation_row)?;
                rows.collect::<std::result::Result<Vec<_>, _>>()?
            };

            let mut count = 0usize;
            for op in ops {
                if extract_internal_error_kind(&op.payload_json)
                    == Some(ProviderErrorKind::AuthDeadToken)
                {
                    continue;
                }
                if op.available_at > now {
                    tx.execute(
                        "UPDATE op_queue
                         SET available_at = ?2, updated_at = ?2
                         WHERE id = ?1 AND status = 'pending'",
                        params![op.id, now_str],
                    )?;
                    count += 1;
                }
            }
            tx.commit()?;
            Ok(count)
        })
    }

    /// Startup migration helper: re-queues any legacy `status = 'failed'` ops whose recorded
    /// `_error_kind` is transient (`network`, `timeout`, `rate_limited`, `service_unavailable`)
    /// back to `pending` so upgrades recover mutations that were previously marked failed.
    pub fn recover_transient_failed_ops(&self, now: DateTime<Utc>) -> Result<usize> {
        let now_str = format_ts(now);
        self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut stmt = tx.prepare(
                "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                        attempts, max_attempts, last_error, undo_of_op_id, available_at,
                        created_at, updated_at
                 FROM op_queue
                 WHERE status = 'failed'",
            )?;
            let ops: Vec<Operation> = stmt
                .query_map([], map_operation_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(stmt);

            let mut recovered = 0usize;
            for op in ops {
                let is_transient = extract_internal_error_kind(&op.payload_json)
                    .is_some_and(ProviderErrorKind::is_transient);
                if !is_transient {
                    continue;
                }
                let cleaned_payload = clear_internal_error_metadata(op.payload_json);
                let payload_str = cleaned_payload
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                tx.execute(
                    "UPDATE op_queue
                     SET status = 'pending',
                         attempts = 0,
                         last_error = NULL,
                         payload_json = ?2,
                         available_at = ?3,
                         updated_at = ?3
                     WHERE id = ?1",
                    params![op.id, payload_str, now_str],
                )?;
                recovered += 1;
            }
            tx.commit()?;
            Ok(recovered)
        })
    }

    /// Counts unresolved (`pending`, `in_flight`, `failed`) operations grouped by `account_id`.
    pub fn count_unresolved_ops_by_account(&self) -> Result<std::collections::HashMap<String, u32>> {
        self.db.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT account_id, COUNT(*)
                 FROM op_queue
                 WHERE status IN ('pending', 'in_flight', 'failed')
                 GROUP BY account_id",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    u32::try_from(row.get::<_, i64>(1)?.max(0)).unwrap_or(u32::MAX),
                ))
            })?;
            let mut out = std::collections::HashMap::new();
            for row in rows {
                let (account_id, count) = row?;
                out.insert(account_id, count);
            }
            Ok(out)
        })
    }

    /// Returns the earliest `available_at` among `pending` ops (excluding auth-paused accounts).
    pub fn next_pending_available_at(&self, account_id: Option<&str>) -> Result<Option<DateTime<Utc>>> {
        self.db.with_connection(|conn| {
            let ops: Vec<Operation> = if let Some(aid) = account_id {
                let mut stmt = conn.prepare(
                    "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                            attempts, max_attempts, last_error, undo_of_op_id, available_at,
                            created_at, updated_at
                     FROM op_queue
                     WHERE status = 'pending' AND account_id = ?1",
                )?;
                let rows = stmt.query_map(params![aid], map_operation_row)?;
                rows.collect::<std::result::Result<Vec<_>, _>>()?
            } else {
                let mut stmt = conn.prepare(
                    "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                            attempts, max_attempts, last_error, undo_of_op_id, available_at,
                            created_at, updated_at
                     FROM op_queue
                     WHERE status = 'pending'",
                )?;
                let rows = stmt.query_map([], map_operation_row)?;
                rows.collect::<std::result::Result<Vec<_>, _>>()?
            };
            Ok(ops
                .into_iter()
                .filter(|op| {
                    extract_internal_error_kind(&op.payload_json)
                        != Some(ProviderErrorKind::AuthDeadToken)
                })
                .map(|op| op.available_at)
                .min())
        })
    }

    /// Fetches a single operation by ID.
    pub fn get_op(&self, op_id: &str) -> Result<Operation> {
        self.db.with_connection(|conn| {
            load_operation(conn, op_id)?
                .ok_or_else(|| HearthError::NotFound(format!("operation '{op_id}' not found")))
        })
    }

    /// Lists all `pending` operations ordered by `available_at ASC, created_at ASC`.
    pub fn list_pending_ops(&self) -> Result<Vec<Operation>> {
        self.db.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                        attempts, max_attempts, last_error, undo_of_op_id, available_at,
                        created_at, updated_at
                 FROM op_queue
                 WHERE status = 'pending'",
            )?;
            let rows = stmt.query_map([], map_operation_row)?;
            let mut ops = Vec::new();
            for row in rows {
                ops.push(row?);
            }
            ops.sort_by(|a, b| {
                a.available_at
                    .cmp(&b.available_at)
                    .then_with(|| a.created_at.cmp(&b.created_at))
                    .then_with(|| a.id.cmp(&b.id))
            });
            Ok(ops)
        })
    }

    /// Lists all operations for a given account ordered chronologically (`created_at ASC`).
    pub fn list_ops_for_account(&self, account_id: &str) -> Result<Vec<Operation>> {
        self.db.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                        attempts, max_attempts, last_error, undo_of_op_id, available_at,
                        created_at, updated_at
                 FROM op_queue
                 WHERE account_id = ?1",
            )?;
            let rows = stmt.query_map(params![account_id], map_operation_row)?;
            let mut ops = Vec::new();
            for row in rows {
                ops.push(row?);
            }
            ops.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
            Ok(ops)
        })
    }

    /// Resets a permanently `failed` operation back to `pending` so it can be retried.
    pub fn requeue_failed_op(&self, op_id: &str) -> Result<Operation> {
        let now = Utc::now();
        let now_str = format_ts(now);

        let updated = self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut op = load_operation(&tx, op_id)?
                .ok_or_else(|| HearthError::NotFound(format!("operation '{op_id}' not found")))?;

            if op.status != OpStatus::Failed {
                return Err(HearthError::Unsupported(format!(
                    "only failed operations can be requeued (current status: {:?})",
                    op.status
                )));
            }

            tx.execute(
                "UPDATE op_queue
                 SET status = 'pending',
                     attempts = 0,
                     last_error = NULL,
                     available_at = ?2,
                     updated_at = ?2
                 WHERE id = ?1",
                params![op.id, now_str],
            )?;

            op.status = OpStatus::Pending;
            op.attempts = 0;
            op.last_error = None;
            op.available_at = now;
            op.updated_at = now;

            tx.commit()?;
            Ok(op)
        })?;

        self.emit_op_status(&OpStatusEvent {
            op_id: updated.id.clone(),
            account_id: updated.account_id.clone(),
            thread_id: updated.thread_id.clone(),
            status: OpStatus::Pending,
            error: None,
            kind: Some(updated.kind.clone()),
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            reverted: false,
            retrying_silently: false,
        });

        Ok(updated)
    }

    /// Returns aggregate counts of `pending`, `in_flight`, and `failed` operations.
    pub fn summary(&self) -> Result<QueueSummary> {
        self.db.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT
                    COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status = 'in_flight' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)
                 FROM op_queue",
            )?;
            let (pending, in_flight, failed): (i64, i64, i64) =
                stmt.query_row([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            Ok(QueueSummary {
                pending: pending.max(0) as usize,
                in_flight: in_flight.max(0) as usize,
                failed: failed.max(0) as usize,
            })
        })
    }

    fn claim_next_due_op(
        &self,
        provider_kind: MailProviderKind,
        account_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<Option<(Operation, Account)>> {
        let provider_str = mail_provider_kind_to_str(provider_kind);
        let now_str = format_ts(now);

        self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;

            let mut due_ops = Vec::new();
            if let Some(aid) = account_id {
                let mut stmt = tx.prepare(
                    "SELECT q.id, q.account_id, q.thread_id, q.message_id, q.op_kind, q.payload_json,
                            q.status, q.attempts, q.max_attempts, q.last_error, q.undo_of_op_id,
                            q.available_at, q.created_at, q.updated_at
                     FROM op_queue q
                     INNER JOIN accounts a ON a.id = q.account_id
                     WHERE q.status = 'pending' AND a.provider = ?1 AND q.account_id = ?2",
                )?;
                let rows = stmt.query_map(params![provider_str, aid], map_operation_row)?;
                for row in rows {
                    let op = row?;
                    if op.available_at <= now {
                        due_ops.push(op);
                    }
                }
            } else {
                let mut stmt = tx.prepare(
                    "SELECT q.id, q.account_id, q.thread_id, q.message_id, q.op_kind, q.payload_json,
                            q.status, q.attempts, q.max_attempts, q.last_error, q.undo_of_op_id,
                            q.available_at, q.created_at, q.updated_at
                     FROM op_queue q
                     INNER JOIN accounts a ON a.id = q.account_id
                     WHERE q.status = 'pending' AND a.provider = ?1",
                )?;
                let rows = stmt.query_map(params![provider_str], map_operation_row)?;
                for row in rows {
                    let op = row?;
                    if op.available_at <= now {
                        due_ops.push(op);
                    }
                }
            }

            due_ops.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
            let Some(mut op) = due_ops.into_iter().next() else {
                return Ok(None);
            };

            let updated_rows = tx.execute(
                "UPDATE op_queue SET status = 'in_flight', updated_at = ?2 WHERE id = ?1 AND status = 'pending'",
                params![op.id, now_str],
            )?;
            if updated_rows == 0 {
                return Ok(None);
            }

            op.status = OpStatus::InFlight;
            op.updated_at = now;

            let account = load_account(&tx, &op.account_id)?.ok_or_else(|| {
                HearthError::NotFound(format!("account '{}' not found", op.account_id))
            })?;

            tx.commit()?;
            Ok(Some((op, account)))
        })
    }

    fn finalize_op_attempt(
        &self,
        mut op: Operation,
        apply_result: Result<()>,
        now: DateTime<Utc>,
    ) -> Result<(Operation, FinalizeMeta)> {
        let now_str = format_ts(now);

        self.db.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut meta = FinalizeMeta::default();

            match apply_result {
                Ok(()) => {
                    let cleaned_payload = clear_internal_error_metadata(op.payload_json.clone());
                    let payload_str = cleaned_payload
                        .as_ref()
                        .map(serde_json::to_string)
                        .transpose()
                        .map_err(|e| HearthError::Serialization(e.to_string()))?;
                    tx.execute(
                        "UPDATE op_queue
                         SET status = 'succeeded', last_error = NULL, payload_json = ?2, updated_at = ?3
                         WHERE id = ?1",
                        params![op.id, payload_str, now_str],
                    )?;
                    op.status = OpStatus::Succeeded;
                    op.last_error = None;
                    op.payload_json = cleaned_payload;
                    op.updated_at = now;
                    debug!(op_id = %op.id, kind = op_kind_to_str(&op.kind), "op_queue succeeded");
                }
                Err(err) => {
                    let err_kind = err.provider_error_kind();
                    let err_msg = err.to_string();
                    meta.error_kind = Some(err_kind);
                    op.last_error = Some(err_msg.clone());
                    op.updated_at = now;

                    match err {
                        HearthError::RateLimited {
                            retry_after_secs, ..
                        } => {
                            // Never burn permanent failure budget on transient rate-limit errors.
                            let rl_attempt = extract_rate_limit_attempts(&op.payload_json)
                                .saturating_add(1);
                            let jittered_secs =
                                compute_transient_op_backoff_secs(&op.id, rl_attempt);
                            let delay_secs = retry_after_secs
                                .max(jittered_secs)
                                .clamp(1, TRANSIENT_OP_BACKOFF_MAX_SECS);
                            let next_available =
                                now + chrono::Duration::seconds(delay_secs as i64);
                            let next_available_str = format_ts(next_available);
                            let next_payload = set_internal_error_metadata(
                                op.payload_json.clone(),
                                err_kind,
                                Some(delay_secs),
                                Some(rl_attempt),
                                None,
                            );
                            let payload_str = serde_json::to_string(&next_payload)
                                .map_err(|e| HearthError::Serialization(e.to_string()))?;
                            tx.execute(
                                "UPDATE op_queue
                                 SET status = 'pending',
                                     last_error = ?2,
                                     payload_json = ?3,
                                     available_at = ?4,
                                     updated_at = ?5
                                 WHERE id = ?1",
                                params![
                                    op.id,
                                    err_msg,
                                    payload_str,
                                    next_available_str,
                                    now_str
                                ],
                            )?;
                            // Push back other currently-due ops for this same account so we don't
                            // fire them into the same rate-limit window.
                            tx.execute(
                                "UPDATE op_queue
                                 SET available_at = ?3,
                                     updated_at = ?4
                                 WHERE account_id = ?1
                                   AND id != ?2
                                   AND status = 'pending'
                                   AND available_at < ?3",
                                params![op.account_id, op.id, next_available_str, now_str],
                            )?;
                            op.status = OpStatus::Pending;
                            op.available_at = next_available;
                            op.payload_json = Some(next_payload);
                            meta.retry_after_secs = Some(delay_secs);
                            meta.retry_at = Some(next_available);
                            meta.retrying_silently = true;
                            warn!(
                                op_id = %op.id,
                                delay_secs,
                                rl_attempt,
                                next_available = %next_available_str,
                                "op_queue rate limited; deferred without consuming permanent attempts"
                            );
                        }
                        HearthError::AuthDeadToken { .. } | HearthError::AuthRequired { .. } => {
                            // Pause op cleanly until the user completes in-place Reconnect.
                            let next_available = now + chrono::Duration::seconds(AUTH_PAUSE_SECS);
                            let next_available_str = format_ts(next_available);
                            let next_payload = set_internal_error_metadata(
                                op.payload_json.clone(),
                                ProviderErrorKind::AuthDeadToken,
                                None,
                                None,
                                None,
                            );
                            let payload_str = serde_json::to_string(&next_payload)
                                .map_err(|e| HearthError::Serialization(e.to_string()))?;
                            tx.execute(
                                "UPDATE op_queue
                                 SET status = 'pending',
                                     last_error = ?2,
                                     payload_json = ?3,
                                     available_at = ?4,
                                     updated_at = ?5
                                 WHERE id = ?1",
                                params![
                                    op.id,
                                    err_msg,
                                    payload_str,
                                    next_available_str,
                                    now_str
                                ],
                            )?;
                            op.status = OpStatus::Pending;
                            op.available_at = next_available;
                            op.payload_json = Some(next_payload);
                            warn!(
                                op_id = %op.id,
                                "op_queue paused on dead auth token; waiting for Reconnect"
                            );
                        }
                        transient_err if transient_err.is_transient() => {
                            // Transient network/timeout/5xx/keychain-lock errors NEVER burn
                            // permanent failure budget and NEVER drop or auto-revert local state.
                            let transient_attempt = extract_transient_attempts(&op.payload_json)
                                .saturating_add(1);
                            let delay_secs =
                                compute_transient_op_backoff_secs(&op.id, transient_attempt);
                            let next_available =
                                now + chrono::Duration::seconds(delay_secs as i64);
                            let next_available_str = format_ts(next_available);
                            let next_payload = set_internal_error_metadata(
                                op.payload_json.clone(),
                                err_kind,
                                Some(delay_secs),
                                None,
                                Some(transient_attempt),
                            );
                            let payload_str = serde_json::to_string(&next_payload)
                                .map_err(|e| HearthError::Serialization(e.to_string()))?;
                            tx.execute(
                                "UPDATE op_queue
                                 SET status = 'pending',
                                     last_error = ?2,
                                     payload_json = ?3,
                                     available_at = ?4,
                                     updated_at = ?5
                                 WHERE id = ?1",
                                params![
                                    op.id,
                                    err_msg,
                                    payload_str,
                                    next_available_str,
                                    now_str
                                ],
                            )?;
                            // Defer other currently-due ops for this same account to the same
                            // backoff window so we don't spin on a down network; wake/online/focus
                            // triggers pull all of them forward immediately.
                            tx.execute(
                                "UPDATE op_queue
                                 SET available_at = ?3,
                                     updated_at = ?4
                                 WHERE account_id = ?1
                                   AND id != ?2
                                   AND status = 'pending'
                                   AND available_at < ?3",
                                params![op.account_id, op.id, next_available_str, now_str],
                            )?;
                            op.status = OpStatus::Pending;
                            op.available_at = next_available;
                            op.payload_json = Some(next_payload);
                            meta.retry_after_secs = Some(delay_secs);
                            meta.retry_at = Some(next_available);
                            meta.retrying_silently = true;
                            warn!(
                                op_id = %op.id,
                                delay_secs,
                                transient_attempt,
                                next_available = %next_available_str,
                                "op_queue transient failure; retrying silently with backoff"
                            );
                        }
                        other_err => {
                            let next_attempts = op.attempts.saturating_add(1);
                            let max_attempts = op.max_attempts.max(1);
                            let non_retryable = matches!(
                                other_err,
                                HearthError::Unsupported(_) | HearthError::NotFound(_)
                            );
                            op.attempts = next_attempts;

                            if !non_retryable && next_attempts < max_attempts {
                                let delay = self.retry_policy.delay_for_attempt(next_attempts);
                                let next_available = now + delay;
                                let next_available_str = format_ts(next_available);
                                let delay_secs = delay.num_seconds().max(1) as u64;
                                let next_payload = set_internal_error_metadata(
                                    op.payload_json.clone(),
                                    err_kind,
                                    Some(delay_secs),
                                    None,
                                    None,
                                );
                                let payload_str = serde_json::to_string(&next_payload)
                                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                                tx.execute(
                                    "UPDATE op_queue
                                     SET status = 'pending',
                                         attempts = ?2,
                                         last_error = ?3,
                                         payload_json = ?4,
                                         available_at = ?5,
                                         updated_at = ?6
                                     WHERE id = ?1",
                                    params![
                                        op.id,
                                        i64::from(next_attempts),
                                        err_msg,
                                        payload_str,
                                        next_available_str,
                                        now_str
                                    ],
                                )?;
                                op.status = OpStatus::Pending;
                                op.available_at = next_available;
                                op.payload_json = Some(next_payload);
                                meta.retry_after_secs = Some(delay_secs);
                                meta.retry_at = Some(next_available);
                                warn!(
                                    op_id = %op.id,
                                    attempts = next_attempts,
                                    max_attempts,
                                    next_available = %next_available_str,
                                    "op_queue attempt failed; scheduled retry"
                                );
                            } else {
                                let next_payload = set_internal_error_metadata(
                                    op.payload_json.clone(),
                                    err_kind,
                                    None,
                                    None,
                                    None,
                                );
                                let payload_str = serde_json::to_string(&next_payload)
                                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                                tx.execute(
                                    "UPDATE op_queue
                                     SET status = 'failed',
                                         attempts = ?2,
                                         last_error = ?3,
                                         payload_json = ?4,
                                         updated_at = ?5
                                     WHERE id = ?1",
                                    params![
                                        op.id,
                                        i64::from(next_attempts),
                                        err_msg,
                                        payload_str,
                                        now_str
                                    ],
                                )?;
                                op.status = OpStatus::Failed;
                                op.payload_json = Some(next_payload);
                                warn!(
                                    op_id = %op.id,
                                    attempts = next_attempts,
                                    max_attempts,
                                    "op_queue exhausted retries; marked failed"
                                );
                            }
                        }
                    }
                }
            }

            tx.commit()?;
            Ok((op, meta))
        })
    }

    fn emit_thread_updated(&self, event: &ThreadUpdatedEvent) {
        if let Some(sink) = &self.event_sink {
            sink.on_thread_updated(event.clone());
        }
    }

    fn emit_op_status(&self, event: &OpStatusEvent) {
        if let Some(sink) = &self.event_sink {
            sink.on_op_status(event.clone());
        }
    }
}

fn format_ts(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339()
}

fn parse_rfc3339(value: &str) -> std::result::Result<DateTime<Utc>, rusqlite::Error> {
    DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })
}

fn payload_to_object(payload: Option<Value>) -> Result<Map<String, Value>> {
    match payload {
        None => Ok(Map::new()),
        Some(Value::Object(map)) => Ok(map),
        Some(_) => Err(HearthError::Serialization(
            "operation payload_json must be a JSON object".to_string(),
        )),
    }
}

/// Returns `true` when an operation is purely local and must never be dispatched to a remote
/// mail provider (AC 9, AC 11: no category write-back to Gmail or any other provider).
fn is_local_only_op(kind: &OpKind, payload: &Map<String, Value>) -> bool {
    match kind {
        OpKind::SetNeedsReply => true,
        OpKind::MoveCategory => {
            !extract_category_id(payload)
                .ok()
                .flatten()
                .is_some_and(|cat| is_spam_category_ref(&cat))
        }
        _ => false,
    }
}

fn validate_payload_for_kind(kind: &OpKind, payload: &Map<String, Value>) -> Result<()> {
    match kind {
        OpKind::ApplyLabel | OpKind::RemoveLabel => {
            extract_label_id(payload)?;
        }
        OpKind::MoveCategory => {
            if !payload.contains_key("category_id") {
                return Err(HearthError::Serialization(
                    "move_category requires 'category_id' in payload_json".to_string(),
                ));
            }
            extract_category_id(payload)?;
            extract_optional_sub_category_id(payload)?;
        }
        OpKind::SetNeedsReply => {
            extract_needs_reply(payload)?;
        }
        OpKind::Snooze => {
            extract_snoozed_until(payload)?;
        }
        OpKind::Archive
        | OpKind::Unarchive
        | OpKind::MarkRead
        | OpKind::MarkUnread
        | OpKind::Star
        | OpKind::Unstar
        | OpKind::Trash
        | OpKind::Untrash
        | OpKind::Unsnooze
        | OpKind::MarkSpam
        | OpKind::UnmarkSpam => {}
    }
    Ok(())
}

fn extract_needs_reply(payload: &Map<String, Value>) -> Result<bool> {
    payload
        .get("needs_reply")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            HearthError::Serialization(
                "set_needs_reply requires boolean 'needs_reply' in payload_json".to_string(),
            )
        })
}

fn extract_optional_sub_category_id(payload: &Map<String, Value>) -> Result<Option<String>> {
    match payload.get("sub_category_id") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(_) => Err(HearthError::Serialization(
            "move_category 'sub_category_id' must be a string or null".to_string(),
        )),
    }
}

fn extract_label_id(payload: &Map<String, Value>) -> Result<String> {
    let raw = payload
        .get("label_id")
        .or_else(|| payload.get("label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HearthError::Serialization(
                "apply_label/remove_label requires non-empty 'label_id' string in payload_json"
                    .to_string(),
            )
        })?;
    Ok(raw.to_string())
}

fn extract_category_id(payload: &Map<String, Value>) -> Result<Option<String>> {
    match payload.get("category_id") {
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Err(HearthError::Serialization(
                    "move_category 'category_id' cannot be empty".to_string(),
                ))
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(Value::Null) => Ok(None),
        _ => Err(HearthError::Serialization(
            "move_category requires string or null 'category_id' in payload_json".to_string(),
        )),
    }
}

fn extract_snoozed_until(payload: &Map<String, Value>) -> Result<String> {
    let raw = payload
        .get("snoozed_until")
        .or_else(|| payload.get("until"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            HearthError::Serialization(
                "snooze requires RFC3339 'snoozed_until' timestamp in payload_json".to_string(),
            )
        })?;
    let parsed = DateTime::parse_from_rfc3339(raw).map_err(|e| {
        HearthError::Serialization(format!("invalid 'snoozed_until' timestamp '{raw}': {e}"))
    })?;
    Ok(parsed.with_timezone(&Utc).to_rfc3339())
}

fn resolve_category_id(conn: &Connection, category_ref: &str) -> Result<String> {
    let by_id: Option<String> = conn
        .query_row(
            "SELECT id FROM categories WHERE id = ?1",
            params![category_ref],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = by_id {
        return Ok(id);
    }

    let by_slug: Option<String> = conn
        .query_row(
            "SELECT id FROM categories WHERE slug = ?1",
            params![category_ref],
            |row| row.get(0),
        )
        .optional()?;
    by_slug.ok_or_else(|| HearthError::NotFound(format!("category '{category_ref}' not found")))
}

fn is_category_hidden(conn: &Connection, category_id: &str) -> Result<bool> {
    let hidden: Option<i64> = conn
        .query_row(
            "SELECT is_hidden FROM categories WHERE id = ?1",
            params![category_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(hidden.unwrap_or(0) != 0)
}

fn capture_thread_snapshot(
    conn: &Connection,
    account_id: &str,
    thread_id: &str,
    message_id: Option<&str>,
) -> Result<ThreadStateSnapshot> {
    let thread_row = conn
        .query_row(
            "SELECT is_archived, is_unread, is_starred, is_trashed, category_id, snoozed_until,
                    classification_source, sub_category_id, sub_classification_source,
                    needs_reply, needs_reply_source
             FROM threads
             WHERE id = ?1 AND account_id = ?2",
            params![thread_id, account_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)? != 0,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, i64>(3)? != 0,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, i64>(9)? != 0,
                    row.get::<_, Option<String>>(10)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| {
            HearthError::NotFound(format!(
                "thread '{thread_id}' not found for account '{account_id}'"
            ))
        })?;

    let mut label_stmt =
        conn.prepare("SELECT label_id FROM thread_labels WHERE thread_id = ?1 ORDER BY label_id ASC")?;
    let label_rows = label_stmt.query_map(params![thread_id], |row| row.get::<_, String>(0))?;
    let mut label_ids = Vec::new();
    for r in label_rows {
        label_ids.push(r?);
    }

    let message_is_unread = if let Some(mid) = message_id {
        let unread: bool = conn
            .query_row(
                "SELECT is_unread FROM messages WHERE id = ?1 AND thread_id = ?2 AND account_id = ?3",
                params![mid, thread_id, account_id],
                |row| Ok(row.get::<_, i64>(0)? != 0),
            )
            .optional()?
            .ok_or_else(|| {
                HearthError::NotFound(format!(
                    "message '{mid}' not found in thread '{thread_id}' for account '{account_id}'"
                ))
            })?;
        Some(unread)
    } else {
        None
    };

    Ok(ThreadStateSnapshot {
        is_archived: thread_row.0,
        is_unread: thread_row.1,
        is_starred: thread_row.2,
        is_trashed: thread_row.3,
        category_id: thread_row.4,
        sub_category_id: thread_row.7,
        classification_source: thread_row.6,
        sub_classification_source: thread_row.8,
        needs_reply: thread_row.9,
        needs_reply_source: thread_row.10,
        snoozed_until: thread_row.5,
        label_ids,
        message_is_unread,
        move_category_learning: None,
    })
}

fn apply_optimistic_mutation(
    conn: &Connection,
    account_id: &str,
    thread_id: &str,
    message_id: Option<&str>,
    kind: &OpKind,
    payload: &Map<String, Value>,
    now_str: &str,
) -> Result<Option<String>> {
    match kind {
        OpKind::Archive => {
            conn.execute(
                "UPDATE threads SET is_archived = 1, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
            conn.execute(
                "DELETE FROM thread_labels
                 WHERE thread_id = ?1
                   AND label_id IN (
                       SELECT id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'
                   )",
                params![thread_id, account_id],
            )?;
        }
        OpKind::Unarchive => {
            conn.execute(
                "UPDATE threads SET is_archived = 0, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (thread_id, label_id)
                 SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'",
                params![thread_id, account_id],
            )?;
        }
        OpKind::MarkRead => {
            conn.execute(
                "UPDATE threads SET is_unread = 0, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
            if let Some(mid) = message_id {
                conn.execute(
                    "UPDATE messages SET is_unread = 0 WHERE id = ?1 AND thread_id = ?2 AND account_id = ?3",
                    params![mid, thread_id, account_id],
                )?;
            }
        }
        OpKind::MarkUnread => {
            conn.execute(
                "UPDATE threads SET is_unread = 1, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
            if let Some(mid) = message_id {
                conn.execute(
                    "UPDATE messages SET is_unread = 1 WHERE id = ?1 AND thread_id = ?2 AND account_id = ?3",
                    params![mid, thread_id, account_id],
                )?;
            }
        }
        OpKind::Star => {
            conn.execute(
                "UPDATE threads SET is_starred = 1, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
        }
        OpKind::Unstar => {
            conn.execute(
                "UPDATE threads SET is_starred = 0, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
        }
        OpKind::Trash => {
            conn.execute(
                "UPDATE threads SET is_trashed = 1, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
        }
        OpKind::Untrash => {
            conn.execute(
                "UPDATE threads SET is_trashed = 0, updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
        }
        OpKind::ApplyLabel => {
            let label_id = extract_label_id(payload)?;
            let label_exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM labels WHERE id = ?1 AND account_id = ?2)",
                params![label_id, account_id],
                |row| row.get(0),
            )?;
            if !label_exists {
                return Err(HearthError::NotFound(format!(
                    "label '{label_id}' not found for account '{account_id}'"
                )));
            }
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                params![thread_id, label_id],
            )?;
            conn.execute(
                "UPDATE threads SET updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
        }
        OpKind::RemoveLabel => {
            let label_id = extract_label_id(payload)?;
            conn.execute(
                "DELETE FROM thread_labels WHERE thread_id = ?1 AND label_id = ?2",
                params![thread_id, label_id],
            )?;
            conn.execute(
                "UPDATE threads SET updated_at = ?2 WHERE id = ?1",
                params![thread_id, now_str],
            )?;
        }
        OpKind::MoveCategory => {
            let category_id = extract_category_id(payload)?;
            let explicit_sub_id = extract_optional_sub_category_id(payload)?;
            let is_undo = payload
                .get(INTERNAL_IS_UNDO_KEY)
                .and_then(Value::as_bool)
                .unwrap_or(false);

            match category_id.as_deref() {
                Some(target) if is_updates_sub_category_ref(target) => {
                    // Moving to an Updates sub-label: keep top-level classification_source if already
                    // in cat-updates (e.g. 'gmail_category'), otherwise move top-level into cat-updates.
                    let (cur_cat, cur_src): (Option<String>, Option<String>) = conn.query_row(
                        "SELECT category_id, classification_source FROM threads WHERE id = ?1",
                        params![thread_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )?;
                    let next_top_src = if cur_cat.as_deref() == Some(UPDATES_CATEGORY_ID) {
                        cur_src
                    } else {
                        Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                    };
                    let next_sub_src = if is_undo {
                        payload
                            .get(INTERNAL_RESTORE_SOURCE_KEY)
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                    } else {
                        Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                    };
                    conn.execute(
                        "UPDATE threads
                         SET category_id = ?1,
                             classification_source = ?2,
                             sub_category_id = ?3,
                             sub_classification_source = ?4,
                             updated_at = ?5
                         WHERE id = ?6",
                        params![
                            UPDATES_CATEGORY_ID,
                            next_top_src,
                            target,
                            next_sub_src,
                            now_str,
                            thread_id,
                        ],
                    )?;
                }
                Some(target) if is_needs_reply_category_ref(target) => {
                    // Needs Reply is a cross-category flag; never clobber top-level tab or sub-label.
                    conn.execute(
                        "UPDATE threads
                         SET needs_reply = 1,
                             needs_reply_source = ?1,
                             updated_at = ?2
                         WHERE id = ?3",
                        params![CLASSIFICATION_SOURCE_MANUAL, now_str, thread_id],
                    )?;
                }
                Some(target) if target == UPDATES_CATEGORY_ID => {
                    let (cur_sub, cur_sub_src): (Option<String>, Option<String>) = conn.query_row(
                        "SELECT sub_category_id, sub_classification_source FROM threads WHERE id = ?1",
                        params![thread_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )?;
                    let (next_sub, next_sub_src) = if let Some(sub) = explicit_sub_id {
                        (Some(sub), Some(CLASSIFICATION_SOURCE_MANUAL.to_string()))
                    } else if let Some(existing_sub) = cur_sub {
                        (Some(existing_sub), cur_sub_src)
                    } else {
                        (
                            Some(NOTIFICATIONS_CATEGORY_ID.to_string()),
                            Some(CLASSIFICATION_SOURCE_FALLBACK.to_string()),
                        )
                    };
                    let next_source = if is_undo {
                        payload
                            .get(INTERNAL_RESTORE_SOURCE_KEY)
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                    } else {
                        Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                    };
                    conn.execute(
                        "UPDATE threads
                         SET category_id = ?1,
                             classification_source = ?2,
                             sub_category_id = ?3,
                             sub_classification_source = ?4,
                             updated_at = ?5
                         WHERE id = ?6",
                        params![
                            target,
                            next_source,
                            next_sub,
                            next_sub_src,
                            now_str,
                            thread_id,
                        ],
                    )?;
                }
                Some(target) => {
                    let next_source = if is_undo {
                        payload
                            .get(INTERNAL_RESTORE_SOURCE_KEY)
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                    } else {
                        Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                    };
                    // Moving outside Updates clears Updates sub-label (no sub-labels outside Updates).
                    conn.execute(
                        "UPDATE threads
                         SET category_id = ?1,
                             classification_source = ?2,
                             sub_category_id = NULL,
                             sub_classification_source = NULL,
                             updated_at = ?3
                         WHERE id = ?4",
                        params![target, next_source, now_str, thread_id],
                    )?;
                }
                None => {
                    conn.execute(
                        "UPDATE threads
                         SET category_id = NULL,
                             classification_source = NULL,
                             sub_category_id = NULL,
                             sub_classification_source = NULL,
                             updated_at = ?1
                         WHERE id = ?2",
                        params![now_str, thread_id],
                    )?;
                }
            }
        }
        OpKind::SetNeedsReply => {
            let needs_reply = extract_needs_reply(payload)?;
            let is_undo = payload
                .get(INTERNAL_IS_UNDO_KEY)
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let next_source = if is_undo {
                payload
                    .get(INTERNAL_RESTORE_SOURCE_KEY)
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            } else {
                Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
            };
            conn.execute(
                "UPDATE threads
                 SET needs_reply = ?1,
                     needs_reply_source = ?2,
                     updated_at = ?3
                 WHERE id = ?4",
                params![if needs_reply { 1 } else { 0 }, next_source, now_str, thread_id],
            )?;
        }
        OpKind::Snooze => {
            let snoozed_until = extract_snoozed_until(payload)?;
            conn.execute(
                "UPDATE threads SET snoozed_until = ?1, is_archived = 1, updated_at = ?2 WHERE id = ?3",
                params![snoozed_until, now_str, thread_id],
            )?;
            conn.execute(
                "DELETE FROM thread_labels
                 WHERE thread_id = ?1
                   AND label_id IN (
                       SELECT id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'
                   )",
                params![thread_id, account_id],
            )?;
        }
        OpKind::Unsnooze => {
            let mark_unread = payload
                .get("mark_unread")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if mark_unread {
                conn.execute(
                    "UPDATE threads SET snoozed_until = NULL, is_archived = 0, is_unread = 1, updated_at = ?1 WHERE id = ?2",
                    params![now_str, thread_id],
                )?;
            } else {
                conn.execute(
                    "UPDATE threads SET snoozed_until = NULL, is_archived = 0, updated_at = ?1 WHERE id = ?2",
                    params![now_str, thread_id],
                )?;
            }
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (thread_id, label_id)
                 SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'",
                params![thread_id, account_id],
            )?;
        }
        OpKind::MarkSpam => {
            conn.execute(
                "UPDATE threads
                 SET category_id = ?1,
                     sub_category_id = NULL,
                     sub_classification_source = NULL,
                     needs_reply = 0,
                     needs_reply_source = NULL,
                     is_archived = 0,
                     updated_at = ?2
                 WHERE id = ?3",
                params![hearth_core::types::SPAM_CATEGORY_ID, now_str, thread_id],
            )?;
            let spam_label_id =
                ensure_system_label(conn, account_id, hearth_core::types::GMAIL_SPAM_LABEL, now_str)?;
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                params![thread_id, spam_label_id],
            )?;
            conn.execute(
                "DELETE FROM thread_labels
                 WHERE thread_id = ?1
                   AND label_id IN (
                       SELECT id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'
                   )",
                params![thread_id, account_id],
            )?;
        }
        OpKind::UnmarkSpam => {
            let restored_category = payload
                .get("category_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !hearth_core::types::is_spam_category_ref(s))
                .and_then(|cat_ref| resolve_category_id(conn, cat_ref).ok());
            conn.execute(
                "UPDATE threads SET category_id = ?1, is_archived = 0, updated_at = ?2 WHERE id = ?3",
                params![restored_category, now_str, thread_id],
            )?;
            conn.execute(
                "DELETE FROM thread_labels
                 WHERE thread_id = ?1
                   AND label_id IN (
                       SELECT id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3
                   )",
                params![thread_id, account_id, hearth_core::types::GMAIL_SPAM_LABEL],
            )?;
            let inbox_label_id = ensure_system_label(conn, account_id, "INBOX", now_str)?;
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                params![thread_id, inbox_label_id],
            )?;
        }
    }

    if matches!(
        kind,
        OpKind::Trash
            | OpKind::Untrash
            | OpKind::MarkSpam
            | OpKind::UnmarkSpam
            | OpKind::MoveCategory
    ) {
        hearth_core::index_threads_conn(conn, &[thread_id.to_string()])?;
    }

    let resulting_category_id: Option<String> = conn.query_row(
        "SELECT category_id FROM threads WHERE id = ?1",
        params![thread_id],
        |row| row.get(0),
    )?;
    Ok(resulting_category_id)
}

fn revert_thread_from_snapshot(
    conn: &Connection,
    op: &Operation,
    previous: &ThreadStateSnapshot,
    now_str: &str,
) -> Result<Option<String>> {
    match op.kind {
        OpKind::Archive | OpKind::Unarchive => {
            conn.execute(
                "UPDATE threads SET is_archived = ?1, updated_at = ?2 WHERE id = ?3",
                params![if previous.is_archived { 1 } else { 0 }, now_str, op.thread_id],
            )?;
            if previous.is_archived {
                conn.execute(
                    "DELETE FROM thread_labels
                     WHERE thread_id = ?1
                       AND label_id IN (
                           SELECT id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'
                       )",
                    params![op.thread_id, op.account_id],
                )?;
            } else {
                let inbox_label_id: Option<String> = conn
                    .query_row(
                        "SELECT id FROM labels WHERE account_id = ?1 AND provider_label_id = 'INBOX'",
                        params![op.account_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                if let Some(lid) = inbox_label_id {
                    if previous.label_ids.iter().any(|id| id == &lid) {
                        conn.execute(
                            "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                            params![op.thread_id, lid],
                        )?;
                    }
                }
            }
        }
        OpKind::MarkRead | OpKind::MarkUnread => {
            conn.execute(
                "UPDATE threads SET is_unread = ?1, updated_at = ?2 WHERE id = ?3",
                params![if previous.is_unread { 1 } else { 0 }, now_str, op.thread_id],
            )?;
            if let (Some(mid), Some(prev_msg_unread)) =
                (op.message_id.as_deref(), previous.message_is_unread)
            {
                conn.execute(
                    "UPDATE messages SET is_unread = ?1 WHERE id = ?2 AND thread_id = ?3 AND account_id = ?4",
                    params![
                        if prev_msg_unread { 1 } else { 0 },
                        mid,
                        op.thread_id,
                        op.account_id
                    ],
                )?;
            }
        }
        OpKind::Star | OpKind::Unstar => {
            conn.execute(
                "UPDATE threads SET is_starred = ?1, updated_at = ?2 WHERE id = ?3",
                params![if previous.is_starred { 1 } else { 0 }, now_str, op.thread_id],
            )?;
        }
        OpKind::Trash | OpKind::Untrash => {
            conn.execute(
                "UPDATE threads SET is_trashed = ?1, updated_at = ?2 WHERE id = ?3",
                params![if previous.is_trashed { 1 } else { 0 }, now_str, op.thread_id],
            )?;
        }
        OpKind::MoveCategory | OpKind::SetNeedsReply => {
            conn.execute(
                "UPDATE threads
                 SET category_id = ?1,
                     classification_source = ?2,
                     sub_category_id = ?3,
                     sub_classification_source = ?4,
                     needs_reply = ?5,
                     needs_reply_source = ?6,
                     updated_at = ?7
                 WHERE id = ?8",
                params![
                    previous.category_id,
                    previous.classification_source,
                    previous.sub_category_id,
                    previous.sub_classification_source,
                    if previous.needs_reply { 1 } else { 0 },
                    previous.needs_reply_source,
                    now_str,
                    op.thread_id
                ],
            )?;
        }
        OpKind::Snooze | OpKind::Unsnooze => {
            conn.execute(
                "UPDATE threads SET snoozed_until = ?1, is_archived = ?2, is_unread = ?3, updated_at = ?4 WHERE id = ?5",
                params![
                    previous.snoozed_until,
                    if previous.is_archived { 1 } else { 0 },
                    if previous.is_unread { 1 } else { 0 },
                    now_str,
                    op.thread_id
                ],
            )?;
            if previous.is_archived {
                conn.execute(
                    "DELETE FROM thread_labels
                     WHERE thread_id = ?1
                       AND label_id IN (
                           SELECT id FROM labels WHERE account_id = ?2 AND provider_label_id = 'INBOX'
                       )",
                    params![op.thread_id, op.account_id],
                )?;
            } else {
                let inbox_label_id: Option<String> = conn
                    .query_row(
                        "SELECT id FROM labels WHERE account_id = ?1 AND provider_label_id = 'INBOX'",
                        params![op.account_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                if let Some(lid) = inbox_label_id {
                    if previous.label_ids.iter().any(|id| id == &lid) {
                        conn.execute(
                            "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                            params![op.thread_id, lid],
                        )?;
                    }
                }
            }
        }
        OpKind::ApplyLabel | OpKind::RemoveLabel => {
            let payload = payload_to_object(op.payload_json.clone())?;
            let label_id = extract_label_id(&payload)?;
            if previous.label_ids.iter().any(|id| id == &label_id) {
                conn.execute(
                    "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                    params![op.thread_id, label_id],
                )?;
            } else {
                conn.execute(
                    "DELETE FROM thread_labels WHERE thread_id = ?1 AND label_id = ?2",
                    params![op.thread_id, label_id],
                )?;
            }
            conn.execute(
                "UPDATE threads SET updated_at = ?2 WHERE id = ?1",
                params![op.thread_id, now_str],
            )?;
        }
        OpKind::MarkSpam | OpKind::UnmarkSpam => {
            conn.execute(
                "UPDATE threads
                 SET category_id = ?1,
                     classification_source = ?2,
                     sub_category_id = ?3,
                     sub_classification_source = ?4,
                     needs_reply = ?5,
                     needs_reply_source = ?6,
                     is_archived = ?7,
                     updated_at = ?8
                 WHERE id = ?9",
                params![
                    previous.category_id,
                    previous.classification_source,
                    previous.sub_category_id,
                    previous.sub_classification_source,
                    if previous.needs_reply { 1 } else { 0 },
                    previous.needs_reply_source,
                    if previous.is_archived { 1 } else { 0 },
                    now_str,
                    op.thread_id
                ],
            )?;
            conn.execute(
                "DELETE FROM thread_labels WHERE thread_id = ?1",
                params![op.thread_id],
            )?;
            for label_id in &previous.label_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                    params![op.thread_id, label_id],
                )?;
            }
        }
    }

    if matches!(
        op.kind,
        OpKind::Trash
            | OpKind::Untrash
            | OpKind::MarkSpam
            | OpKind::UnmarkSpam
            | OpKind::MoveCategory
    ) {
        hearth_core::index_threads_conn(conn, std::slice::from_ref(&op.thread_id))?;
    }

    let resulting_category_id: Option<String> = conn.query_row(
        "SELECT category_id FROM threads WHERE id = ?1",
        params![op.thread_id],
        |row| row.get(0),
    )?;
    Ok(resulting_category_id)
}

fn extract_previous_snapshot(op: &Operation) -> Result<ThreadStateSnapshot> {
    let Some(Value::Object(map)) = &op.payload_json else {
        return Err(HearthError::Serialization(format!(
            "operation '{}' is missing payload_json._previous snapshot",
            op.id
        )));
    };
    let prev_val = map.get(PREVIOUS_SNAPSHOT_KEY).ok_or_else(|| {
        HearthError::Serialization(format!(
            "operation '{}' is missing '_previous' state snapshot",
            op.id
        ))
    })?;
    serde_json::from_value(prev_val.clone()).map_err(|e| {
        HearthError::Serialization(format!(
            "invalid '_previous' snapshot on operation '{}': {e}",
            op.id
        ))
    })
}

fn build_inverse_op(
    op: &Operation,
    previous: &ThreadStateSnapshot,
) -> Result<(OpKind, Map<String, Value>)> {
    let mut payload = Map::new();
    let inv_kind = match op.kind {
        OpKind::Archive => OpKind::Unarchive,
        OpKind::Unarchive => OpKind::Archive,
        OpKind::MarkRead => OpKind::MarkUnread,
        OpKind::MarkUnread => OpKind::MarkRead,
        OpKind::Star => OpKind::Unstar,
        OpKind::Unstar => OpKind::Star,
        OpKind::Trash => OpKind::Untrash,
        OpKind::Untrash => OpKind::Trash,
        OpKind::ApplyLabel => {
            let orig = payload_to_object(op.payload_json.clone())?;
            let label_id = extract_label_id(&orig)?;
            payload.insert("label_id".to_string(), Value::String(label_id));
            OpKind::RemoveLabel
        }
        OpKind::RemoveLabel => {
            let orig = payload_to_object(op.payload_json.clone())?;
            let label_id = extract_label_id(&orig)?;
            payload.insert("label_id".to_string(), Value::String(label_id));
            OpKind::ApplyLabel
        }
        OpKind::MoveCategory => {
            let cat_val = match &previous.category_id {
                Some(cat) => Value::String(cat.clone()),
                None => Value::Null,
            };
            let source_val = match &previous.classification_source {
                Some(src) => Value::String(src.clone()),
                None => Value::Null,
            };
            payload.insert("category_id".to_string(), cat_val);
            if let Some(ref sub) = previous.sub_category_id {
                payload.insert("sub_category_id".to_string(), Value::String(sub.clone()));
            }
            payload.insert("create_sender_rule".to_string(), Value::Bool(false));
            payload.insert(INTERNAL_IS_UNDO_KEY.to_string(), Value::Bool(true));
            payload.insert(INTERNAL_RESTORE_SOURCE_KEY.to_string(), source_val);
            OpKind::MoveCategory
        }
        OpKind::SetNeedsReply => {
            let source_val = match &previous.needs_reply_source {
                Some(src) => Value::String(src.clone()),
                None => Value::Null,
            };
            payload.insert("needs_reply".to_string(), Value::Bool(previous.needs_reply));
            payload.insert("create_sender_rule".to_string(), Value::Bool(false));
            payload.insert(INTERNAL_IS_UNDO_KEY.to_string(), Value::Bool(true));
            payload.insert(INTERNAL_RESTORE_SOURCE_KEY.to_string(), source_val);
            OpKind::SetNeedsReply
        }
        OpKind::Snooze | OpKind::Unsnooze => match &previous.snoozed_until {
            Some(ts) => {
                payload.insert("snoozed_until".to_string(), Value::String(ts.clone()));
                OpKind::Snooze
            }
            None => OpKind::Unsnooze,
        },
        OpKind::MarkSpam => {
            if let Some(prev_cat) = previous
                .category_id
                .as_deref()
                .filter(|c| !hearth_core::types::is_spam_category_ref(c))
            {
                payload.insert(
                    "category_id".to_string(),
                    Value::String(prev_cat.to_string()),
                );
            }
            OpKind::UnmarkSpam
        }
        OpKind::UnmarkSpam => OpKind::MarkSpam,
    };
    Ok((inv_kind, payload))
}

fn revert_move_category_learning(
    conn: &Connection,
    account_id: &str,
    learning: Option<&MoveCategoryLearningSnapshot>,
    now_str: &str,
) -> Result<Vec<ThreadUpdatedEvent>> {
    let Some(learning) = learning else {
        return Ok(Vec::new());
    };

    delete_sender_rule_conn(conn, &learning.created_rule_id)?;
    if let Some(ref replaced) = learning.replaced_rule {
        restore_sender_rule_conn(conn, replaced)?;
    }

    let mut events = Vec::new();
    for sib in &learning.refiled_siblings {
        conn.execute(
            "UPDATE threads
             SET category_id = ?1,
                 sub_category_id = ?2,
                 classification_source = ?3,
                 sub_classification_source = ?4,
                 needs_reply = ?5,
                 needs_reply_source = ?6,
                 ai_provider_id = ?7,
                 updated_at = ?8
             WHERE id = ?9",
            params![
                sib.previous_category_id,
                sib.previous_sub_category_id,
                sib.previous_classification_source,
                sib.previous_sub_classification_source,
                if sib.previous_needs_reply { 1 } else { 0 },
                sib.previous_needs_reply_source,
                sib.previous_ai_provider_id,
                now_str,
                sib.thread_id,
            ],
        )?;
        events.push(ThreadUpdatedEvent {
            account_id: account_id.to_string(),
            thread_id: sib.thread_id.clone(),
            category_id: sib.previous_category_id.clone(),
            reason: "sender_rule_reverted".to_string(),
        });
    }

    Ok(events)
}

fn ensure_system_label(
    conn: &Connection,
    account_id: &str,
    provider_label_id: &str,
    now_str: &str,
) -> Result<String> {
    if let Some(existing_id) = conn
        .query_row(
            "SELECT id FROM labels WHERE account_id = ?1 AND provider_label_id = ?2",
            params![account_id, provider_label_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(existing_id);
    }
    let id = format!("{account_id}:{provider_label_id}");
    conn.execute(
        "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
         VALUES (?1, ?2, ?3, ?3, 'system', NULL, ?4)",
        params![id, account_id, provider_label_id, now_str],
    )?;
    Ok(id)
}

fn insert_operation(conn: &Connection, op: &Operation) -> Result<()> {
    let payload_str = op
        .payload_json
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| HearthError::Serialization(e.to_string()))?;

    conn.execute(
        "INSERT INTO op_queue (
            id, account_id, thread_id, message_id, op_kind, payload_json, status,
            attempts, max_attempts, last_error, undo_of_op_id, available_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            op.id,
            op.account_id,
            op.thread_id,
            op.message_id,
            op_kind_to_str(&op.kind),
            payload_str,
            op_status_to_str(op.status),
            i64::from(op.attempts),
            i64::from(op.max_attempts),
            op.last_error,
            op.undo_of_op_id,
            format_ts(op.available_at),
            format_ts(op.created_at),
            format_ts(op.updated_at),
        ],
    )?;
    Ok(())
}

fn load_operation(conn: &Connection, op_id: &str) -> Result<Option<Operation>> {
    conn.query_row(
        "SELECT id, account_id, thread_id, message_id, op_kind, payload_json, status,
                attempts, max_attempts, last_error, undo_of_op_id, available_at,
                created_at, updated_at
         FROM op_queue
         WHERE id = ?1",
        params![op_id],
        map_operation_row,
    )
    .optional()
    .map_err(HearthError::from)
}

fn load_account(conn: &Connection, account_id: &str) -> Result<Option<Account>> {
    conn.query_row(
        "SELECT id, provider, email, display_name, avatar_url, sync_cursor, last_sync_at,
                created_at, updated_at
         FROM accounts
         WHERE id = ?1",
        params![account_id],
        |row| {
            let provider_str: String = row.get(1)?;
            let provider = MailProviderKind::parse(&provider_str).ok_or_else(|| {
                rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    format!("unknown provider '{provider_str}'").into(),
                )
            })?;
            let last_sync_at: Option<String> = row.get(6)?;
            let created_at: String = row.get(7)?;
            let updated_at: String = row.get(8)?;
            Ok(Account {
                id: row.get(0)?,
                provider,
                email: row.get(2)?,
                display_name: row.get(3)?,
                avatar_url: row.get(4)?,
                sync_cursor: row.get(5)?,
                last_sync_at: last_sync_at.as_deref().map(parse_rfc3339).transpose()?,
                created_at: parse_rfc3339(&created_at)?,
                updated_at: parse_rfc3339(&updated_at)?,
            })
        },
    )
    .optional()
    .map_err(HearthError::from)
}

fn map_operation_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Operation> {
    let kind_str: String = row.get(4)?;
    let kind = parse_op_kind(&kind_str)?;
    let payload_raw: Option<String> = row.get(5)?;
    let payload_json = payload_raw
        .as_deref()
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(e))
        })?;
    let status_str: String = row.get(6)?;
    let status = parse_op_status(&status_str)?;
    let attempts = row.get::<_, i64>(7)?.max(0) as u32;
    let max_attempts = row.get::<_, i64>(8)?.max(0) as u32;
    let available_at: String = row.get(11)?;
    let created_at: String = row.get(12)?;
    let updated_at: String = row.get(13)?;

    Ok(Operation {
        id: row.get(0)?,
        account_id: row.get(1)?,
        thread_id: row.get(2)?,
        message_id: row.get(3)?,
        kind,
        payload_json,
        status,
        attempts,
        max_attempts,
        last_error: row.get(9)?,
        undo_of_op_id: row.get(10)?,
        available_at: parse_rfc3339(&available_at)?,
        created_at: parse_rfc3339(&created_at)?,
        updated_at: parse_rfc3339(&updated_at)?,
    })
}

fn op_kind_to_str(kind: &OpKind) -> &'static str {
    match kind {
        OpKind::Archive => "archive",
        OpKind::Unarchive => "unarchive",
        OpKind::MarkRead => "mark_read",
        OpKind::MarkUnread => "mark_unread",
        OpKind::Star => "star",
        OpKind::Unstar => "unstar",
        OpKind::Trash => "trash",
        OpKind::Untrash => "untrash",
        OpKind::ApplyLabel => "apply_label",
        OpKind::RemoveLabel => "remove_label",
        OpKind::MoveCategory => "move_category",
        OpKind::SetNeedsReply => "set_needs_reply",
        OpKind::Snooze => "snooze",
        OpKind::Unsnooze => "unsnooze",
        OpKind::MarkSpam => "mark_spam",
        OpKind::UnmarkSpam => "unmark_spam",
    }
}

fn parse_op_kind(value: &str) -> rusqlite::Result<OpKind> {
    match value {
        "archive" => Ok(OpKind::Archive),
        "unarchive" => Ok(OpKind::Unarchive),
        "mark_read" => Ok(OpKind::MarkRead),
        "mark_unread" => Ok(OpKind::MarkUnread),
        "star" => Ok(OpKind::Star),
        "unstar" => Ok(OpKind::Unstar),
        "trash" => Ok(OpKind::Trash),
        "untrash" => Ok(OpKind::Untrash),
        "apply_label" => Ok(OpKind::ApplyLabel),
        "remove_label" => Ok(OpKind::RemoveLabel),
        "move_category" => Ok(OpKind::MoveCategory),
        "set_needs_reply" => Ok(OpKind::SetNeedsReply),
        "snooze" => Ok(OpKind::Snooze),
        "unsnooze" => Ok(OpKind::Unsnooze),
        "mark_spam" => Ok(OpKind::MarkSpam),
        "unmark_spam" => Ok(OpKind::UnmarkSpam),
        other => Err(rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            format!("unknown op_kind '{other}'").into(),
        )),
    }
}

fn op_status_to_str(status: OpStatus) -> &'static str {
    match status {
        OpStatus::Pending => "pending",
        OpStatus::InFlight => "in_flight",
        OpStatus::Succeeded => "succeeded",
        OpStatus::Failed => "failed",
        OpStatus::Undone => "undone",
    }
}

fn parse_op_status(value: &str) -> rusqlite::Result<OpStatus> {
    match value {
        "pending" => Ok(OpStatus::Pending),
        "in_flight" => Ok(OpStatus::InFlight),
        "succeeded" => Ok(OpStatus::Succeeded),
        "failed" => Ok(OpStatus::Failed),
        "undone" => Ok(OpStatus::Undone),
        other => Err(rusqlite::Error::FromSqlConversionFailure(
            6,
            rusqlite::types::Type::Text,
            format!("unknown op status '{other}'").into(),
        )),
    }
}

fn mail_provider_kind_to_str(kind: MailProviderKind) -> &'static str {
    kind.as_str()
}

#[derive(Debug, Clone, Default)]
struct FinalizeMeta {
    error_kind: Option<ProviderErrorKind>,
    retry_after_secs: Option<u64>,
    retry_at: Option<DateTime<Utc>>,
    retrying_silently: bool,
}

/// Computes deterministic jittered exponential backoff in seconds for transient op retries:
/// `5s * 2^(attempt-1)` capped at `300s` (5 minutes) with equal jitter `[0.5x .. 1.0x]` derived
/// from `op_id` + `attempt` so concurrent ops spread out deterministically.
pub fn compute_transient_op_backoff_secs(op_id: &str, attempt: u32) -> u64 {
    let exp = attempt.saturating_sub(1).min(8);
    let cap = TRANSIENT_OP_BACKOFF_BASE_SECS
        .saturating_mul(1u64 << exp)
        .min(TRANSIENT_OP_BACKOFF_MAX_SECS);
    if cap <= 1 {
        return 1;
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325 ^ u64::from(attempt);
    for b in op_id.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let half = (cap / 2).max(1);
    let span = cap - half + 1;
    (half + (hash % span)).clamp(1, TRANSIENT_OP_BACKOFF_MAX_SECS)
}

fn extract_internal_error_kind(payload: &Option<Value>) -> Option<ProviderErrorKind> {
    let raw = payload
        .as_ref()?
        .get(INTERNAL_ERROR_KIND_KEY)?
        .as_str()?;
    serde_json::from_value(Value::String(raw.to_string())).ok()
}

fn extract_internal_retry_after_secs(payload: &Option<Value>) -> Option<u64> {
    payload
        .as_ref()?
        .get(INTERNAL_RETRY_AFTER_SECS_KEY)?
        .as_u64()
}

fn extract_rate_limit_attempts(payload: &Option<Value>) -> u32 {
    payload
        .as_ref()
        .and_then(|v| v.get(INTERNAL_RATE_LIMIT_ATTEMPTS_KEY))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(0)
}

fn extract_transient_attempts(payload: &Option<Value>) -> u32 {
    payload
        .as_ref()
        .and_then(|v| v.get(INTERNAL_TRANSIENT_ATTEMPTS_KEY))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(0)
}

fn set_internal_error_metadata(
    payload: Option<Value>,
    error_kind: ProviderErrorKind,
    retry_after_secs: Option<u64>,
    rate_limit_attempts: Option<u32>,
    transient_attempts: Option<u32>,
) -> Value {
    let mut map = match payload {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    if let Ok(Value::String(s)) = serde_json::to_value(error_kind) {
        map.insert(INTERNAL_ERROR_KIND_KEY.to_string(), Value::String(s));
    }
    match retry_after_secs {
        Some(secs) => {
            map.insert(
                INTERNAL_RETRY_AFTER_SECS_KEY.to_string(),
                Value::Number(serde_json::Number::from(secs)),
            );
        }
        None => {
            map.remove(INTERNAL_RETRY_AFTER_SECS_KEY);
        }
    }
    if let Some(rl) = rate_limit_attempts {
        map.insert(
            INTERNAL_RATE_LIMIT_ATTEMPTS_KEY.to_string(),
            Value::Number(serde_json::Number::from(rl)),
        );
    }
    if let Some(tr) = transient_attempts {
        map.insert(
            INTERNAL_TRANSIENT_ATTEMPTS_KEY.to_string(),
            Value::Number(serde_json::Number::from(tr)),
        );
    }
    Value::Object(map)
}

fn clear_internal_error_metadata(payload: Option<Value>) -> Option<Value> {
    let Some(Value::Object(mut map)) = payload else {
        return payload;
    };
    map.remove(INTERNAL_ERROR_KIND_KEY);
    map.remove(INTERNAL_RETRY_AFTER_SECS_KEY);
    map.remove(INTERNAL_RATE_LIMIT_ATTEMPTS_KEY);
    map.remove(INTERNAL_TRANSIENT_ATTEMPTS_KEY);
    Some(Value::Object(map))
}

fn operation_to_queue_item(op: Operation) -> OpQueueItem {
    let error_kind = extract_internal_error_kind(&op.payload_json);
    let retry_after_secs = extract_internal_retry_after_secs(&op.payload_json);
    OpQueueItem {
        op_id: op.id,
        account_id: op.account_id,
        thread_id: op.thread_id,
        kind: op.kind,
        status: op.status,
        attempts: op.attempts,
        error: op.last_error,
        error_kind,
        retry_after_secs,
        available_at: op.available_at,
        updated_at: op.updated_at,
    }
}
