use std::sync::Arc;

use chrono::Utc;
use hearth_core::{
    DraftRequest, DraftTone, EmailAddress, FetchedThread, HearthError, Message, NetworkLogPurpose,
    OpKind, Thread, CLASSIFICATION_SOURCE_MANUAL, CLASSIFICATION_SOURCE_SENDER_RULE,
};
use hearth_ops::OpEventSink;
use serde::Serialize;

use crate::commands::{
    classify_thread_with_sink, enqueue_op_with_sink, generate_draft_with_sink,
    get_thread_with_state, list_account_tab_sources_with_state,
    list_sender_bundle_prefs_with_state, list_sender_rules_with_state,
    run_v6_reclassify_if_needed, trigger_sync_with_sink, undo_op_with_sink, validate_send_request,
    ClassifyThreadRequest, EnqueueOpRequest, HearthEventSink, NoopEventSink, SendMessageRequest,
};
use crate::fake_provider::{DEMO_PERSONAL_ACCOUNT_ID, DEMO_WORK_ACCOUNT_ID};
use crate::state::AppState;
use crate::storage;

#[derive(Debug, Clone, Serialize)]
pub struct SmokeTestReport {
    pub status: String,
    pub accounts_synced: usize,
    pub threads_synced: usize,
    pub visible_categories_count: usize,
    pub robinhood_demo_alerts_count: usize,
    pub deterministic_rules_zero_network_verified: bool,
    pub sender_learning_and_undo_verified: bool,
    pub manual_move_preserved_on_reclassify: bool,
    pub classified_thread_id: String,
    pub classified_label: Option<String>,
    pub classified_provider: String,
    pub network_log_classify_entries: usize,
    pub archive_op_id: String,
    pub undo_op_id: String,
    pub archived_then_restored: bool,
    pub draft_provider_id: String,
    pub draft_length: usize,
    pub manual_send_guard_verified: bool,
    pub op_queue_send_rows: i64,
    pub network_log_send_rows: usize,
}

fn count_classify_network_logs(state: &AppState) -> Result<usize, String> {
    let entries = state.db.list_network_log(200).map_err(|e| e.to_string())?;
    Ok(entries
        .into_iter()
        .filter(|e| e.purpose == NetworkLogPurpose::Classify)
        .count())
}

pub async fn run_smoke_test(state: AppState) -> Result<SmokeTestReport, String> {
    state
        .seed_demo_if_empty()
        .map_err(|e| format!("failed to seed demo accounts: {e}"))?;

    // 1. Verify exactly 11 visible categories in order (5 tabs + Needs Reply view + 4 Updates sub-labels + Spam; Important & Newsletters hidden).
    let categories = state.db.list_categories().map_err(|e| e.to_string())?;
    let expected_slugs = [
        "primary",
        "needs-reply",
        "social",
        "promotions",
        "updates",
        "forums",
        "receipts",
        "shipping",
        "security",
        "notifications",
        "spam",
    ];
    let actual_slugs: Vec<&str> = categories.iter().map(|c| c.slug.as_str()).collect();
    if actual_slugs != expected_slugs || categories.iter().any(|c| c.is_hidden) {
        return Err(format!(
            "expected 11 visible categories {expected_slugs:?}, got {actual_slugs:?}"
        ));
    }

    // Verify default Robinhood bundle preference is enabled.
    let bundle_prefs = list_sender_bundle_prefs_with_state(&state)?;
    if !bundle_prefs
        .iter()
        .any(|p| p.sender_key == "robinhood.com" && p.enabled)
    {
        return Err("expected robinhood.com bundle preference enabled by default".to_string());
    }

    let sink: Arc<dyn HearthEventSink> = Arc::new(NoopEventSink);
    let accounts = state.db.list_accounts().map_err(|e| e.to_string())?;
    if accounts.is_empty() {
        return Err("expected seeded demo accounts".to_string());
    }

    let mut total_threads_synced = 0usize;
    for account in &accounts {
        let sync_res =
            trigger_sync_with_sink(&state, Arc::clone(&sink), account.id.clone()).await?;
        total_threads_synced += sync_res.threads_upserted;
    }

    let tab_sources = list_account_tab_sources_with_state(&state)?;
    if !tab_sources
        .iter()
        .all(|ts| ts.tab_source == hearth_core::AccountTabSource::Gmail)
    {
        return Err(format!(
            "expected demo Gmail accounts to detect AccountTabSource::Gmail, got {tab_sources:?}"
        ));
    }

    let personal_threads = state
        .db
        .list_threads(Some(DEMO_PERSONAL_ACCOUNT_ID), None, 100)
        .map_err(|e| e.to_string())?;
    let robinhood_demo_alerts_count = personal_threads
        .iter()
        .filter(|t| t.id.starts_with("thr-demo-rh-"))
        .count();
    if robinhood_demo_alerts_count < 7 {
        return Err(format!(
            "expected at least 7 synthetic Robinhood demo alerts, found {robinhood_demo_alerts_count}"
        ));
    }

    let work_threads = state
        .db
        .list_threads(Some(DEMO_WORK_ACCOUNT_ID), None, 50)
        .map_err(|e| e.to_string())?;
    let target = work_threads
        .iter()
        .find(|t| t.id == "thr-demo-1")
        .or_else(|| work_threads.first())
        .cloned()
        .ok_or_else(|| "no synced work threads available for smoke test".to_string())?;

    let fetched = get_thread_with_state(&state, target.id.clone()).await?;
    if fetched.messages.is_empty() {
        return Err("expected messages in fetched demo thread".to_string());
    }

    // 2. Verify Gmail category inheritance + deterministic Updates sub-label + Needs Reply rules
    //    produce ZERO classify network log entries (including AC 4: zero model calls for Primary/Social/Promotions/Forums).
    let classify_logs_before_rules = count_classify_network_logs(&state)?;
    let rule_checks: [(&str, &str, Option<&str>, bool); 11] = [
        ("thr-demo-1", "cat-primary", None, true),
        ("thr-demo-shipping-usps", "cat-updates", Some("cat-shipping"), false),
        ("thr-demo-security-1", "cat-updates", Some("cat-security"), false),
        ("thr-demo-swappa-comment", "cat-updates", Some("cat-notifications"), false),
        ("thr-demo-swappa-notice", "cat-updates", Some("cat-notifications"), false),
        ("thr-demo-esign-req", "cat-updates", Some("cat-notifications"), false),
        ("thr-demo-esign-done", "cat-updates", Some("cat-notifications"), false),
        ("thr-demo-rh-aapl", "cat-updates", Some("cat-notifications"), false),
        ("thr-demo-social-reddit", "cat-social", None, false),
        ("thr-demo-promo-1", "cat-promotions", None, false),
        ("thr-demo-forum-1", "cat-forums", None, false),
    ];
    for (tid, expected_cat, expected_sub, expected_nr) in rule_checks {
        let _res = classify_thread_with_sink(
            &state,
            sink.as_ref(),
            ClassifyThreadRequest {
                thread_id: tid.to_string(),
                subject: String::new(),
                body_excerpt: String::new(),
                labels: vec![],
                profile_id: None,
            },
        )
        .await?;
        let fetched_after = get_thread_with_state(&state, tid.to_string()).await?;
        if fetched_after.thread.category_id.as_deref() != Some(expected_cat)
            || fetched_after.thread.sub_category_id.as_deref() != expected_sub
            || fetched_after.thread.needs_reply != expected_nr
        {
            return Err(format!(
                "rule check failed for {tid}: expected ({expected_cat}, {expected_sub:?}, nr={expected_nr}), got ({:?}, {:?}, nr={})",
                fetched_after.thread.category_id,
                fetched_after.thread.sub_category_id,
                fetched_after.thread.needs_reply,
            ));
        }
    }
    let classify_logs_after_rules = count_classify_network_logs(&state)?;
    if classify_logs_after_rules != classify_logs_before_rules {
        return Err(format!(
            "AC #4 violation: deterministic/Gmail-tab classification created {} network_log entries",
            classify_logs_after_rules - classify_logs_before_rules
        ));
    }

    // 3. Classify an ambiguous Updates thread via configured ClassifierRouter (hits mock Jev server
    //    inside Updates if configured, or falls back to 'off' -> notifications in CLI demo smoke).
    let now_model = Utc::now();
    let model_updates_id = "thr-smoke-updates-model".to_string();
    storage::upsert_fetched_threads(
        &state.db,
        &[FetchedThread {
            thread: Thread {
                id: model_updates_id.clone(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-smoke-updates-model".to_string(),
                subject: "Quarterly service summary for account".to_string(),
                snippet: "Your quarterly account summary is ready to review.".to_string(),
                participants: vec![EmailAddress {
                    name: Some("Partner Portal".to_string()),
                    email: "portal@service-demo.example".to_string(),
                }],
                category_id: Some("cat-updates".to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now_model,
                message_count: 1,
                label_ids: vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: Some("gmail_category".to_string()),
                decision_signals: None,
                created_at: now_model,
                updated_at: now_model,
            },
            messages: vec![Message {
                id: "msg-smoke-updates-model".to_string(),
                thread_id: model_updates_id.clone(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_message_id: "pm-smoke-updates-model".to_string(),
                from_addr: EmailAddress {
                    name: Some("Partner Portal".to_string()),
                    email: "portal@service-demo.example".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Quarterly service summary for account".to_string(),
                snippet: "Your quarterly account summary is ready to review.".to_string(),
                body_text: Some("Your quarterly account summary is ready to review.".to_string()),
                body_html: None,
                sent_at: now_model,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()],
                created_at: now_model,
            }],
            labels: vec![],
        }],
        &[],
    )
    .map_err(|e| e.to_string())?;

    let decision = match classify_thread_with_sink(
        &state,
        sink.as_ref(),
        ClassifyThreadRequest {
            thread_id: model_updates_id.clone(),
            subject: "Quarterly service summary for account".to_string(),
            body_excerpt: "Your quarterly account summary is ready to review.".to_string(),
            labels: vec![],
            profile_id: None,
        },
    )
    .await
    {
        Ok(resp) => resp,
        Err(_) => {
            classify_thread_with_sink(
                &state,
                sink.as_ref(),
                ClassifyThreadRequest {
                    thread_id: model_updates_id.clone(),
                    subject: "Quarterly service summary for account".to_string(),
                    body_excerpt: "Your quarterly account summary is ready to review.".to_string(),
                    labels: vec![],
                    profile_id: Some("off".to_string()),
                },
            )
            .await?
        }
    };
    let model_updates_after = get_thread_with_state(&state, model_updates_id.clone()).await?;
    let classified_sub_slug = model_updates_after
        .thread
        .sub_category_id
        .as_deref()
        .map(|id| id.strip_prefix("cat-").unwrap_or(id).to_string());
    let _ = storage::upsert_fetched_threads(&state.db, &[], std::slice::from_ref(&model_updates_id));

    let classify_entries = count_classify_network_logs(&state)?;

    // 4. Sender learning inside Updates: manual MoveCategory to sub-label `cat-receipts` creates
    //    correction rule -> next Updates message from same sender classified locally with ZERO
    //    model call -> `z` undo reverts thread + rule.
    let move_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
            thread_id: "thr-demo-5".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({
                "category_id": "cat-receipts",
                "create_sender_rule": true
            })),
        },
    )?;

    let moved_ci = get_thread_with_state(&state, "thr-demo-5".to_string()).await?;
    if moved_ci.thread.category_id.as_deref() != Some("cat-updates")
        || moved_ci.thread.sub_category_id.as_deref() != Some("cat-receipts")
        || moved_ci.thread.sub_classification_source.as_deref()
            != Some(CLASSIFICATION_SOURCE_MANUAL)
    {
        return Err(
            "expected MoveCategory to stamp cat-updates + sub_category_id cat-receipts + manual source"
                .to_string(),
        );
    }

    let created_rules = list_sender_rules_with_state(
        &state,
        Some("correction".to_string()),
        Some(DEMO_WORK_ACCOUNT_ID.to_string()),
    )?;
    let ci_rule = created_rules
        .iter()
        .find(|r| r.sender_key == "ci@northstar-demo.example" && r.category_id == "cat-receipts")
        .cloned()
        .ok_or_else(|| "expected sender rule created for ci@northstar-demo.example".to_string())?;

    let now = Utc::now();
    let followup_id = "thr-smoke-learned-ci".to_string();
    storage::upsert_fetched_threads(
        &state.db,
        &[FetchedThread {
            thread: Thread {
                id: followup_id.clone(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-smoke-learned-ci".to_string(),
                subject: "Synthetic follow-up build status".to_string(),
                snippet: "Next message from learned sender.".to_string(),
                participants: vec![EmailAddress {
                    name: Some("Build Runner".to_string()),
                    email: "ci@northstar-demo.example".to_string(),
                }],
                category_id: Some("cat-updates".to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: Some("gmail_category".to_string()),
                decision_signals: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![Message {
                id: "msg-smoke-learned-ci".to_string(),
                thread_id: followup_id.clone(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_message_id: "pm-smoke-learned-ci".to_string(),
                from_addr: EmailAddress {
                    name: Some("Build Runner".to_string()),
                    email: "ci@northstar-demo.example".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Synthetic follow-up build status".to_string(),
                snippet: "Next message from learned sender.".to_string(),
                body_text: Some("Next message from learned sender.".to_string()),
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()],
                created_at: now,
            }],
            labels: vec![],
        }],
        &[],
    )
    .map_err(|e| e.to_string())?;

    let classify_logs_before_learned = count_classify_network_logs(&state)?;
    let _learned_decision = classify_thread_with_sink(
        &state,
        sink.as_ref(),
        ClassifyThreadRequest {
            thread_id: followup_id.clone(),
            subject: String::new(),
            body_excerpt: String::new(),
            labels: vec![],
            profile_id: None,
        },
    )
    .await?;
    let classify_logs_after_learned = count_classify_network_logs(&state)?;
    if classify_logs_after_learned != classify_logs_before_learned {
        return Err("expected learned sender rule classification to make 0 model calls".to_string());
    }
    let followup_after = get_thread_with_state(&state, followup_id.clone()).await?;
    if followup_after.thread.sub_category_id.as_deref() != Some("cat-receipts")
        || followup_after.thread.sub_classification_source.as_deref()
            != Some(CLASSIFICATION_SOURCE_SENDER_RULE)
    {
        return Err(format!(
            "expected follow-up Updates thread to record sub_category_id=cat-receipts + sender_rule, got {:?} / {:?}",
            followup_after.thread.sub_category_id,
            followup_after.thread.sub_classification_source
        ));
    }
    let updated_rule = state
        .db
        .get_sender_rule(&ci_rule.id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "expected sender rule to exist before undo".to_string())?;
    if updated_rule.hit_count < 1 {
        return Err("expected sender rule hit_count to increment".to_string());
    }

    // Undo (`z`) reverts both thr-demo-5 and deletes the created sender rule.
    let _undo_move = undo_op_with_sink(&state, Arc::clone(&sink), move_op.id.clone())?;
    let restored_ci = get_thread_with_state(&state, "thr-demo-5".to_string()).await?;
    if restored_ci.thread.sub_category_id.as_deref() != Some("cat-notifications") {
        return Err(
            "expected undo of MoveCategory to restore thr-demo-5 sub_category_id to cat-notifications"
                .to_string(),
        );
    }
    if state
        .db
        .get_sender_rule(&ci_rule.id)
        .map_err(|e| e.to_string())?
        .is_some()
    {
        return Err("expected undo of MoveCategory to delete created sender rule".to_string());
    }
    // Remove temporary synthetic smoke thread so counts remain clean.
    let _ = storage::upsert_fetched_threads(&state.db, &[], std::slice::from_ref(&followup_id));

    // 5. Verify v6 reclassification / reclassify_all preserves manually moved threads.
    let manual_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
            thread_id: "thr-demo-3".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(serde_json::json!({
                "category_id": "cat-notifications",
                "create_sender_rule": false
            })),
        },
    )?;
    state
        .db
        .set_metadata(hearth_core::METADATA_NEEDS_V6_RECLASSIFY, "1")
        .map_err(|e| e.to_string())?;
    let v6_res = run_v6_reclassify_if_needed(&state, sink.as_ref()).await?;
    let v6_failed = v6_res.as_ref().map(|r| r.failed).unwrap_or(0);
    if v6_failed > 0 {
        if !state.db.needs_v6_reclassify().map_err(|e| e.to_string())? {
            return Err(
                "expected v6 reclassify flag to remain set after partial model failure".to_string(),
            );
        }
        let prev_cfg = state.read_config()?;
        let mut off_cfg = prev_cfg.clone();
        off_cfg.classifier.active = "off".to_string();
        let _ = state.update_config(off_cfg)?;
        let retry_res = run_v6_reclassify_if_needed(&state, sink.as_ref()).await;
        let _ = state.update_config(prev_cfg);
        retry_res?;
    }
    if state.db.needs_v6_reclassify().map_err(|e| e.to_string())? {
        return Err("expected v6 reclassify flag to clear after full reclassification".to_string());
    }
    let after_reclass = get_thread_with_state(&state, "thr-demo-3".to_string()).await?;
    if after_reclass.thread.sub_category_id.as_deref() != Some("cat-notifications")
        || after_reclass.thread.sub_classification_source.as_deref()
            != Some(CLASSIFICATION_SOURCE_MANUAL)
    {
        return Err(
            "v6 reclassify overwrote a manually moved Updates sub-label thread".to_string(),
        );
    }
    let _ = undo_op_with_sink(&state, Arc::clone(&sink), manual_op.id)?;

    // 6. Optimistic archive -> drain -> undo -> drain.
    let archive_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: target.account_id.clone(),
            thread_id: target.id.clone(),
            message_id: None,
            kind: OpKind::Archive,
            payload_json: None,
        },
    )?;

    let after_archive = get_thread_with_state(&state, target.id.clone()).await?;
    if !after_archive.thread.is_archived {
        return Err("expected optimistic archive to mark thread archived".to_string());
    }

    let provider = state.mail_provider_for(
        accounts
            .iter()
            .find(|a| a.id == target.account_id)
            .map(|a| a.provider)
            .unwrap_or(hearth_core::MailProviderKind::Gmail),
    );
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));
    engine
        .drain_due(provider.as_ref())
        .await
        .map_err(|e| e.to_string())?;

    let undo_op = undo_op_with_sink(&state, Arc::clone(&sink), archive_op.id.clone())?;
    engine
        .drain_due(provider.as_ref())
        .await
        .map_err(|e| e.to_string())?;

    let after_undo = get_thread_with_state(&state, target.id.clone()).await?;
    if after_undo.thread.is_archived {
        return Err("expected undo to restore thread is_archived = false".to_string());
    }

    // 7. Review-only draft generation (never sends).
    let cfg = state.read_config()?;
    let (draft_provider_id, draft_length) = if cfg.drafting.active == "off" {
        match generate_draft_with_sink(
            &state,
            sink.as_ref(),
            DraftRequest {
                request_id: uuid::Uuid::new_v4().to_string(),
                account_id: target.account_id.clone(),
                thread_id: Some(target.id.clone()),
                prompt: "Draft a concise acknowledgment for this synthetic thread.".to_string(),
                thread_context: Some(target.snippet.clone()),
                tone: Some(DraftTone::Concise),
                ..DraftRequest::default()
            },
        )
        .await
        {
            Ok(d) => (d.provider_id, d.body_text.len()),
            Err(_) => ("off".to_string(), 0),
        }
    } else {
        let draft = generate_draft_with_sink(
            &state,
            sink.as_ref(),
            DraftRequest {
                request_id: uuid::Uuid::new_v4().to_string(),
                account_id: target.account_id.clone(),
                thread_id: Some(target.id.clone()),
                prompt: "Draft a concise acknowledgment for this synthetic thread.".to_string(),
                thread_context: Some(target.snippet.clone()),
                tone: Some(DraftTone::Concise),
                ..DraftRequest::default()
            },
        )
        .await?;
        (draft.provider_id, draft.body_text.len())
    };

    // 8. Verify Hard Rule #1: unconfirmed send rejected & zero send records exist.
    let rejected = validate_send_request(SendMessageRequest {
        account_id: target.account_id.clone(),
        to: vec![EmailAddress {
            name: None,
            email: "peer@hearth-demo.example".to_string(),
        }],
        cc: vec![],
        bcc: vec![],
        subject: "Test".to_string(),
        body_text: "Test".to_string(),
        body_html: None,
        in_reply_to_message_id: None,
        thread_id: Some(target.id.clone()),
        user_confirmed_send: false,
        attachment_ids: vec![],
        gmail_draft_id: None,
    });
    if !matches!(rejected, Err(HearthError::ExplicitSendConfirmationRequired)) {
        return Err(
            "expected ExplicitSendConfirmationRequired for user_confirmed_send=false".to_string(),
        );
    }

    let op_queue_send_rows: i64 = state
        .db
        .with_connection(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM op_queue WHERE op_kind = 'send'",
                [],
                |row| row.get(0),
            )?;
            Ok(count)
        })
        .map_err(|e| e.to_string())?;

    let network_log_send_rows = state
        .db
        .list_network_log(100)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|e| e.purpose == NetworkLogPurpose::MailSend)
        .count();

    if op_queue_send_rows != 0 || network_log_send_rows != 0 || state.fake_provider.sent_count() != 0
    {
        return Err("Hard Rule #1 violation: unexpected send operation detected".to_string());
    }

    Ok(SmokeTestReport {
        status: "ok".to_string(),
        accounts_synced: accounts.len(),
        threads_synced: total_threads_synced,
        visible_categories_count: categories.len(),
        robinhood_demo_alerts_count,
        deterministic_rules_zero_network_verified: true,
        sender_learning_and_undo_verified: true,
        manual_move_preserved_on_reclassify: true,
        classified_thread_id: target.id,
        classified_label: classified_sub_slug.or(decision.label),
        classified_provider: decision.provider_id,
        network_log_classify_entries: classify_entries,
        archive_op_id: archive_op.id,
        undo_op_id: undo_op.id,
        archived_then_restored: !after_undo.thread.is_archived,
        draft_provider_id,
        draft_length,
        manual_send_guard_verified: true,
        op_queue_send_rows,
        network_log_send_rows,
    })
}
