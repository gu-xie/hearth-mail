use chrono::Utc;
use serde_json::Value;
use tauri::{AppHandle, State};

use hearth_classify::{
    evaluate_needs_reply, BatchClassifyItem, ClassificationMode, ClassifyThreadOptions,
    CorrectionExample, RuleEvalOptions, RuleInput, SearchCandidateInput, SenderRuleSpec,
    SmartRuleSpec, ThreadClassificationResult,
};
use hearth_core::{
    AccountTabSource, Category, ClassifierProfileKind, CreateSmartRuleRequest, DecisionResponse,
    HealthStatus, NetworkLogEntry, ProviderHealth, SenderBundlePref, SenderRule, SenderRuleSource,
    SmartRule, ThreadClassificationUpdate, UpdateSmartRuleRequest, UpsertSenderRule,
    CLASSIFICATION_SOURCE_MANUAL, CLASSIFICATION_SOURCE_REPLIED, SPAM_CATEGORY_ID,
};
use hearth_ops::ThreadUpdatedEvent as OpsThreadUpdatedEvent;

use crate::events::{ProviderHealthEvent, SyncProgressEvent};
use crate::state::AppState;
use crate::storage;

use super::{
    emit_new_network_logs, err_str, ClassifyBacklogRequest, ClassifyBacklogResult,
    ClassifyThreadRequest, HearthEventSink, SemanticSearchRerankItem, SemanticSearchRerankRequest,
    SemanticSearchRerankResult, TauriEventSink,
};

/// Deterministically re-evaluates `needs_reply` for threads that just received a new
/// non-draft message during sync (zero AI/network calls).
///
/// - Threads previously auto-cleared as `replied` (or unflagged) re-enter **Needs Reply**
///   when a new incoming message from someone else qualifies.
/// - Threads whose latest non-draft message is from the user are cleared with `replied`.
/// - Explicit `manual` overrides, Spam, and trashed threads are left untouched.
pub fn reconcile_needs_reply_for_threads(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: &str,
    thread_ids: &[String],
) -> usize {
    if thread_ids.is_empty() {
        return 0;
    }
    let sender_rules = to_sender_rule_specs(
        state
            .db
            .list_sender_rules(Some(account_id), None)
            .unwrap_or_default(),
    );
    let mut updated = 0usize;
    let mut seen = std::collections::HashSet::with_capacity(thread_ids.len());
    for thread_id in thread_ids {
        if !seen.insert(thread_id.as_str()) {
            continue;
        }
        let Some(existing) = storage::get_thread_needs_reply_state(&state.db, thread_id)
            .ok()
            .flatten()
        else {
            continue;
        };
        if existing.is_trashed
            || existing.category_id.as_deref() == Some(SPAM_CATEGORY_ID)
            || existing.needs_reply_source.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL)
        {
            continue;
        }
        let Some((_acc, rule_input)) =
            storage::load_thread_rule_input(&state.db, thread_id, None, None)
                .ok()
                .flatten()
        else {
            continue;
        };
        let decision = evaluate_needs_reply(&rule_input, &sender_rules, RuleEvalOptions::default());
        let next = if !existing.needs_reply && decision.needs_reply {
            Some((true, decision.source.map(|s| s.as_str().to_string())))
        } else if existing.needs_reply && rule_input.latest_message_is_from_user {
            Some((false, Some(CLASSIFICATION_SOURCE_REPLIED.to_string())))
        } else {
            None
        };
        let Some((next_needs_reply, next_source)) = next else {
            continue;
        };
        let update = ThreadClassificationUpdate {
            needs_reply: Some(next_needs_reply),
            needs_reply_source: Some(next_source),
            respect_manual: true,
            ..Default::default()
        };
        if state
            .db
            .update_thread_classification_v6(thread_id, &update)
            .unwrap_or(false)
        {
            updated += 1;
            sink.on_thread_updated(OpsThreadUpdatedEvent {
                account_id: account_id.to_string(),
                thread_id: thread_id.clone(),
                category_id: existing.category_id,
                reason: "classified".to_string(),
            });
        }
    }
    updated
}

fn build_classification_context(categories: &[Category]) -> Option<Value> {
    let mut descriptions = serde_json::Map::new();
    for cat in categories {
        if let Some(desc) = cat
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            descriptions.insert(
                cat.slug.clone(),
                Value::String(format!("{} — {}", cat.name, desc)),
            );
        }
    }
    if descriptions.is_empty() {
        None
    } else {
        Some(serde_json::json!({ "label_descriptions": descriptions }))
    }
}

fn to_sender_rule_specs(rules: Vec<SenderRule>) -> Vec<SenderRuleSpec> {
    rules
        .into_iter()
        .map(|r| SenderRuleSpec {
            id: r.id,
            account_id: r.account_id,
            sender_key: r.sender_key,
            subject_pattern: r.subject_pattern,
            category_id: r.category_id,
            source: r.source.as_str().to_string(),
        })
        .collect()
}

fn to_smart_rule_specs(rules: Vec<SmartRule>) -> Vec<SmartRuleSpec> {
    rules
        .into_iter()
        .filter(|r| r.enabled)
        .map(|r| SmartRuleSpec {
            id: r.id,
            name: r.name,
            description: r.description,
            min_confidence: r.min_confidence,
        })
        .collect()
}

fn to_correction_examples(rules: &[SenderRuleSpec]) -> Vec<CorrectionExample> {
    rules
        .iter()
        .filter(|r| r.source == "correction")
        .take(hearth_classify::MAX_IN_CONTEXT_CORRECTIONS)
        .map(|r| CorrectionExample {
            sender_key: r.sender_key.clone(),
            subject_pattern: r.subject_pattern.clone(),
            target_category: r.category_id.clone(),
        })
        .collect()
}

fn classification_mode_for_tab_source(source: AccountTabSource) -> ClassificationMode {
    match source {
        AccountTabSource::Gmail => ClassificationMode::GmailCategories,
        AccountTabSource::Hearth => ClassificationMode::LocalFallback,
    }
}

fn record_classification_rule_hits(db: &hearth_core::Database, result: &ThreadClassificationResult) {
    let mut recorded: Vec<&str> = Vec::new();
    for rule_id in [
        result.matched_rule_id.as_deref(),
        result.sub_matched_rule_id.as_deref(),
        result.needs_reply_matched_rule_id.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !recorded.contains(&rule_id) {
            let _ = db.record_sender_rule_hit(rule_id);
            recorded.push(rule_id);
        }
    }
}

fn persist_classification_result(
    db: &hearth_core::Database,
    thread_id: &str,
    result: &ThreadClassificationResult,
    respect_manual: bool,
) -> Result<Option<(String, Option<String>)>, String> {
    let update = ThreadClassificationUpdate {
        category_id: Some(Some(result.category_id.clone())),
        classification_source: Some(Some(result.source.as_str().to_string())),
        sub_category_id: Some(result.sub_category_id.clone()),
        sub_classification_source: Some(result.sub_source.map(|s| s.as_str().to_string())),
        needs_reply: Some(result.needs_reply),
        needs_reply_source: Some(result.needs_reply_source.map(|s| s.as_str().to_string())),
        ai_confidence: Some(Some(result.confidence)),
        ai_provider_id: Some(Some(result.provider_id.clone())),
        decision_signals: result.decision_signals.clone().map(Some),
        respect_manual,
    };
    storage::update_thread_classification_v6(db, thread_id, &update).map_err(err_str)
}

pub async fn classify_thread_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    let rule_input = match storage::load_thread_rule_input(
        &state.db,
        &req.thread_id,
        Some(&req.subject),
        Some(&req.body_excerpt),
    )
    .map_err(err_str)?
    {
        Some((_account_id, input)) => input,
        None => RuleInput {
            account_id: None,
            from_address: String::new(),
            subject: req.subject.clone(),
            body_excerpt: req.body_excerpt.clone(),
            headers: std::collections::HashMap::new(),
            label_ids: Vec::new(),
            has_user_sent_message: false,
            latest_message_is_from_user: false,
        },
    };

    let tab_source = rule_input
        .account_id
        .as_deref()
        .and_then(|aid| state.db.get_account_tab_source(aid).ok())
        .unwrap_or(AccountTabSource::Hearth);
    let mode = classification_mode_for_tab_source(tab_source);
    let resolved_gmail_category = state
        .db
        .resolve_gmail_category_for_thread(&req.thread_id)
        .ok()
        .flatten()
        .map(ToString::to_string);

    let sender_rules = to_sender_rule_specs(
        state
            .db
            .list_sender_rules(rule_input.account_id.as_deref(), None)
            .map_err(err_str)?,
    );

    let router = state
        .classifier_router_for_inference(req.profile_id.as_deref())
        .map_err(|e| e.to_string())?;
    let started_at = Utc::now();

    let categories = state.db.list_categories().map_err(err_str)?;
    let context = build_classification_context(&categories);
    let smart_rules = to_smart_rule_specs(
        state
            .db
            .list_smart_rules(rule_input.account_id.as_deref(), true)
            .unwrap_or_default(),
    );
    let recent_corrections = to_correction_examples(&sender_rules);
    let active_caps = router.active_provider_capabilities();
    let enrich_signals = active_caps.supports_score_questions || !smart_rules.is_empty();

    let result = router
        .classify_thread(
            &rule_input,
            &sender_rules,
            ClassifyThreadOptions {
                mode,
                latest_message_label_ids: None,
                resolved_gmail_category,
                smart_rules,
                recent_corrections,
                attachments: Vec::new(),
                enrich_signals,
            },
            context,
        )
        .await
        .map_err(|e| e.to_string())?;

    record_classification_rule_hits(&state.db, &result);

    if let Some((account_id, resolved_cat)) =
        persist_classification_result(&state.db, &req.thread_id, &result, false)?
    {
        sink.on_thread_updated(OpsThreadUpdatedEvent {
            account_id,
            thread_id: req.thread_id,
            category_id: resolved_cat,
            reason: "classified".to_string(),
        });
    }

    if result.called_model {
        emit_new_network_logs(state, sink, started_at);
    }

    let response = match result.model_outcome {
        Some(mut outcome) => {
            outcome.response.label = Some(result.category.clone());
            outcome.response.provider_id = result.provider_id.clone();
            outcome.response
        }
        None => DecisionResponse {
            request_id: uuid::Uuid::new_v4().to_string(),
            provider_id: result.provider_id,
            model: result.source.as_str().to_string(),
            label: Some(result.category.clone()),
            confidence: result.confidence,
            scores: vec![hearth_core::LabelScore {
                label: result.category,
                probability: result.confidence,
            }],
            raw_score: None,
            latency_ms: 0,
            leaves_device: result.leaves_device,
        },
    };
    Ok(response)
}

fn extract_classifier_network_error(entries: &[NetworkLogEntry], active_profile: &str) -> String {
    entries
        .iter()
        .rev()
        .find_map(|entry| {
            entry
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    entry
                        .status_code
                        .filter(|&c| !(200..300).contains(&c))
                        .map(|code| format!("Classifier '{active_profile}' returned HTTP {code}"))
                })
        })
        .unwrap_or_else(|| {
            format!("Active classifier '{active_profile}' failed and fell back to 'off'")
        })
}

pub async fn run_v4_reclassify_if_needed(
    state: &AppState,
    sink: &dyn HearthEventSink,
) -> Result<Option<ClassifyBacklogResult>, String> {
    let _guard = state.v4_reclassify_lock.lock().await;
    if !state.db.needs_v4_reclassify().map_err(err_str)? {
        return Ok(None);
    }
    let result = classify_backlog_with_sink(
        state,
        sink,
        ClassifyBacklogRequest {
            account_id: None,
            limit: Some(u32::MAX),
            reclassify_all: Some(true),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await?;
    if result.failed == 0 || result.total_candidates == 0 {
        state.db.clear_v4_reclassify_flag().map_err(err_str)?;
    }
    Ok(Some(result))
}

pub async fn run_v6_reclassify_if_needed(
    state: &AppState,
    sink: &dyn HearthEventSink,
) -> Result<Option<ClassifyBacklogResult>, String> {
    let _guard = state.v6_reclassify_lock.lock().await;
    if !state.db.needs_v6_reclassify().map_err(err_str)? {
        return Ok(None);
    }
    if let Ok(accounts) = state.db.list_accounts() {
        for account in accounts {
            let _ = storage::refresh_gmail_categories_for_account(&state.db, &account.id);
        }
    }
    let result = classify_backlog_with_sink(
        state,
        sink,
        ClassifyBacklogRequest {
            account_id: None,
            limit: Some(u32::MAX),
            reclassify_all: Some(true),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await?;
    if result.failed == 0 || result.total_candidates == 0 {
        state.db.clear_v6_reclassify_flag().map_err(err_str)?;
    }
    Ok(Some(result))
}

pub async fn classify_backlog_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ClassifyBacklogRequest,
    only_unevaluated: bool,
) -> Result<ClassifyBacklogResult, String> {
    let router = state
        .classifier_router_for_inference(req.profile_id.as_deref())
        .map_err(|e| e.to_string())?;
    let active_profile = router.config().classifier.active.clone();
    let active_kind = router
        .config()
        .classifier
        .profiles
        .get(&active_profile)
        .map(|p| p.kind)
        .unwrap_or(ClassifierProfileKind::Off);

    let requested_thread_ids: Vec<String> = req
        .thread_ids
        .unwrap_or_default()
        .into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    let has_thread_id_filter = !requested_thread_ids.is_empty();

    let categories = state.db.list_categories().map_err(err_str)?;
    let classification_context = build_classification_context(&categories);
    let tab_sources = state.db.list_account_tab_sources().map_err(err_str)?;

    let account_filter = req
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let reclassify_all = req.reclassify_all.unwrap_or(false);
    let limit = req.limit.unwrap_or(50) as usize;

    let sender_rules = to_sender_rule_specs(
        state
            .db
            .list_sender_rules(account_filter, None)
            .map_err(err_str)?,
    );

    let candidates = if has_thread_id_filter {
        let mut requested_order = std::collections::HashMap::<&str, usize>::new();
        for (idx, id) in requested_thread_ids.iter().enumerate() {
            requested_order.entry(id.as_str()).or_insert(idx);
        }
        let effective_only_unevaluated = only_unevaluated || !reclassify_all;
        let mut matched: Vec<_> = storage::list_threads_for_classification(
            &state.db,
            account_filter,
            effective_only_unevaluated,
            reclassify_all,
            usize::MAX,
        )
        .map_err(err_str)?
        .into_iter()
        .filter(|c| requested_order.contains_key(c.thread_id.as_str()))
        .collect();
        matched.sort_by_key(|c| {
            requested_order
                .get(c.thread_id.as_str())
                .copied()
                .unwrap_or(usize::MAX)
        });
        matched.truncate(limit);
        matched
    } else {
        storage::list_threads_for_classification(
            &state.db,
            account_filter,
            only_unevaluated,
            reclassify_all,
            limit,
        )
        .map_err(err_str)?
    };

    let total_candidates = candidates.len();
    let progress_account_id = account_filter
        .map(ToString::to_string)
        .unwrap_or_else(|| "classify".to_string());

    if candidates.is_empty() {
        return Ok(ClassifyBacklogResult {
            active_profile,
            total_candidates: 0,
            classified: 0,
            categorized: 0,
            left_in_other: 0,
            failed: 0,
            last_error: None,
        });
    }

    sink.emit_sync_progress(SyncProgressEvent {
        account_id: progress_account_id.clone(),
        phase: "classifying".to_string(),
        processed: 0,
        total: Some(total_candidates),
        done: false,
        updated_at: Utc::now(),
        error_kind: None,
        retry_after_secs: None,
        retry_at: None,
        error: None,
        repair_count: None,
        retrying_silently: false,
        needs_user_action: false,
        action_reason: None,
        first_failed_at: None,
        consecutive_failures: None,
    });

    let mut classified = 0usize;
    let mut categorized = 0usize;
    let mut left_in_other = 0usize;
    let mut failed = 0usize;
    let mut model_classified = 0usize;
    let mut consecutive_model_failures = 0usize;
    let mut last_error: Option<String> = None;
    let mut last_latency_ms: Option<u64> = None;
    let mut processed = 0usize;
    let smart_rules = to_smart_rule_specs(
        state
            .db
            .list_smart_rules(account_filter, true)
            .unwrap_or_default(),
    );
    let recent_corrections = to_correction_examples(&sender_rules);
    let active_caps = router.active_provider_capabilities();
    let use_inverted_batch = active_caps.max_batch_emails > 1;
    let enrich_signals = active_caps.supports_score_questions || !smart_rules.is_empty();

    if use_inverted_batch {
        let batch_chunk_size = active_caps.max_batch_emails.clamp(1, 30);
        for chunk in candidates.chunks(batch_chunk_size) {
            let attempt_started_at = Utc::now();
            let batch_items: Vec<BatchClassifyItem> = chunk
                .iter()
                .map(|candidate| {
                    let rule_input = candidate.to_rule_input();
                    let tab_source = tab_sources
                        .get(&candidate.account_id)
                        .copied()
                        .unwrap_or(AccountTabSource::Hearth);
                    let mode = classification_mode_for_tab_source(tab_source);
                    let resolved_gmail_category = state
                        .db
                        .resolve_gmail_category_for_thread(&candidate.thread_id)
                        .ok()
                        .flatten()
                        .map(ToString::to_string);
                    BatchClassifyItem {
                        thread_id: candidate.thread_id.clone(),
                        input: rule_input,
                        options: ClassifyThreadOptions {
                            mode,
                            latest_message_label_ids: None,
                            resolved_gmail_category,
                            smart_rules: smart_rules.clone(),
                            recent_corrections: recent_corrections.clone(),
                            attachments: Vec::new(),
                            enrich_signals,
                        },
                    }
                })
                .collect();

            let batch_results = router
                .classify_threads_batch(
                    &batch_items,
                    &sender_rules,
                    &smart_rules,
                    &recent_corrections,
                    classification_context.as_ref(),
                )
                .await;

            let new_logs = emit_new_network_logs(state, sink, attempt_started_at);

            for (candidate, res) in chunk.iter().zip(batch_results) {
                match res {
                    Ok(result) => {
                        let fell_back_to_off = active_kind != ClassifierProfileKind::Off
                            && result.called_model
                            && result.model_outcome.as_ref().is_some_and(|outcome| {
                                outcome.used_fallback
                                    && router
                                        .config()
                                        .classifier
                                        .profiles
                                        .get(&outcome.response.provider_id)
                                        .is_some_and(|p| p.kind == ClassifierProfileKind::Off)
                            });

                        if fell_back_to_off {
                            failed += 1;
                            consecutive_model_failures += 1;
                            last_error =
                                Some(extract_classifier_network_error(&new_logs, &active_profile));
                        } else {
                            record_classification_rule_hits(&state.db, &result);
                            if result.called_model {
                                model_classified += 1;
                                consecutive_model_failures = 0;
                                if let Some(ref outcome) = result.model_outcome {
                                    last_latency_ms = Some(outcome.response.latency_ms);
                                }
                            }

                            match persist_classification_result(
                                &state.db,
                                &candidate.thread_id,
                                &result,
                                true,
                            ) {
                                Ok(Some((account_id, resolved_cat))) => {
                                    classified += 1;
                                    if resolved_cat.is_some() {
                                        categorized += 1;
                                    } else {
                                        left_in_other += 1;
                                    }
                                    sink.on_thread_updated(OpsThreadUpdatedEvent {
                                        account_id,
                                        thread_id: candidate.thread_id.clone(),
                                        category_id: resolved_cat,
                                        reason: "classified".to_string(),
                                    });
                                }
                                Ok(None) => {}
                                Err(err) => {
                                    failed += 1;
                                    last_error = Some(err);
                                }
                            }
                        }
                    }
                    Err(err) => {
                        failed += 1;
                        consecutive_model_failures += 1;
                        last_error = Some(err.to_string());
                    }
                }
                processed += 1;
            }

            sink.emit_sync_progress(SyncProgressEvent {
                account_id: progress_account_id.clone(),
                phase: "classifying".to_string(),
                processed,
                total: Some(total_candidates),
                done: false,
                updated_at: Utc::now(),
                error_kind: None,
                retry_after_secs: None,
                retry_at: None,
                error: None,
                repair_count: None,
                retrying_silently: false,
                needs_user_action: false,
                action_reason: None,
                first_failed_at: None,
                consecutive_failures: None,
            });

            if consecutive_model_failures >= 2 && model_classified == 0 {
                break;
            }
        }
    } else {
    for candidate in candidates {
        let attempt_started_at = Utc::now();
        let rule_input = candidate.to_rule_input();
        let tab_source = tab_sources
            .get(&candidate.account_id)
            .copied()
            .unwrap_or(AccountTabSource::Hearth);
        let mode = classification_mode_for_tab_source(tab_source);
        let resolved_gmail_category = state
            .db
            .resolve_gmail_category_for_thread(&candidate.thread_id)
            .ok()
            .flatten()
            .map(ToString::to_string);

        let res = router
            .classify_thread(
                &rule_input,
                &sender_rules,
                ClassifyThreadOptions {
                    mode,
                    latest_message_label_ids: None,
                    resolved_gmail_category,
                    smart_rules: smart_rules.clone(),
                    recent_corrections: recent_corrections.clone(),
                    attachments: Vec::new(),
                    enrich_signals,
                },
                classification_context.clone(),
            )
            .await;

        match res {
            Ok(result) => {
                let new_logs = if result.called_model {
                    emit_new_network_logs(state, sink, attempt_started_at)
                } else {
                    Vec::new()
                };

                let fell_back_to_off = active_kind != ClassifierProfileKind::Off
                    && result.called_model
                    && result.model_outcome.as_ref().is_some_and(|outcome| {
                        outcome.used_fallback
                            && router
                                .config()
                                .classifier
                                .profiles
                                .get(&outcome.response.provider_id)
                                .is_some_and(|p| p.kind == ClassifierProfileKind::Off)
                    });

                if fell_back_to_off {
                    failed += 1;
                    consecutive_model_failures += 1;
                    last_error = Some(extract_classifier_network_error(&new_logs, &active_profile));
                } else {
                    record_classification_rule_hits(&state.db, &result);
                    if result.called_model {
                        model_classified += 1;
                        consecutive_model_failures = 0;
                        if let Some(ref outcome) = result.model_outcome {
                            last_latency_ms = Some(outcome.response.latency_ms);
                        }
                    }

                    match persist_classification_result(&state.db, &candidate.thread_id, &result, true)
                    {
                        Ok(Some((account_id, resolved_cat))) => {
                            classified += 1;
                            if resolved_cat.is_some() {
                                categorized += 1;
                            } else {
                                left_in_other += 1;
                            }
                            sink.on_thread_updated(OpsThreadUpdatedEvent {
                                account_id,
                                thread_id: candidate.thread_id,
                                category_id: resolved_cat,
                                reason: "classified".to_string(),
                            });
                        }
                        Ok(None) => {}
                        Err(err) => {
                            failed += 1;
                            last_error = Some(err);
                        }
                    }
                }
            }
            Err(err) => {
                let _ = emit_new_network_logs(state, sink, attempt_started_at);
                failed += 1;
                consecutive_model_failures += 1;
                last_error = Some(err.to_string());
            }
        }

        processed += 1;
        sink.emit_sync_progress(SyncProgressEvent {
            account_id: progress_account_id.clone(),
            phase: "classifying".to_string(),
            processed,
            total: Some(total_candidates),
            done: false,
            updated_at: Utc::now(),
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            error: None,
            repair_count: None,
            retrying_silently: false,
            needs_user_action: false,
            action_reason: None,
            first_failed_at: None,
            consecutive_failures: None,
        });

        if consecutive_model_failures >= 2 && model_classified == 0 {
            break;
        }
    }
    }

    let health_status = if classified > 0 && failed == 0 {
        HealthStatus::Healthy
    } else if classified > 0 {
        HealthStatus::Degraded
    } else {
        HealthStatus::Unavailable
    };
    let health_message = match (&last_error, classified, failed) {
        (Some(err), 0, _) => Some(err.clone()),
        (Some(err), _, f) if f > 0 => Some(format!("Classified {classified}, {f} failed: {err}")),
        _ => Some(format!(
            "Classified {classified} threads ({categorized} categorized)"
        )),
    };
    sink.emit_provider_health(ProviderHealthEvent {
        health: ProviderHealth {
            provider_id: active_profile.clone(),
            status: health_status,
            latency_ms: last_latency_ms,
            message: health_message,
            checked_at: Utc::now(),
        },
    });

    let terminal_phase = if !only_unevaluated && classified == 0 && failed > 0 {
        "failed"
    } else {
        "complete"
    };
    sink.emit_sync_progress(SyncProgressEvent {
        account_id: progress_account_id,
        phase: terminal_phase.to_string(),
        processed,
        total: Some(total_candidates),
        done: true,
        updated_at: Utc::now(),
        error_kind: None,
        retry_after_secs: None,
        retry_at: None,
        error: None,
        repair_count: None,
        retrying_silently: false,
        needs_user_action: false,
        action_reason: None,
        first_failed_at: None,
        consecutive_failures: None,
    });

    Ok(ClassifyBacklogResult {
        active_profile,
        total_candidates,
        classified,
        categorized,
        left_in_other,
        failed,
        last_error,
    })
}

pub async fn check_classifier_health_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    let cfg = state.read_config()?;
    let target_profile = profile_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| cfg.classifier.active.clone());

    if let Some(profile) = cfg.classifier.profiles.get(&target_profile) {
        if crate::state::classifier_profile_requires_missing_key(profile, state.secrets.as_ref()) {
            let health = ProviderHealth {
                provider_id: target_profile,
                status: HealthStatus::Unavailable,
                latency_ms: None,
                message: Some(
                    "Cloud AI is inactive until you enter your own API key.".to_string(),
                ),
                checked_at: Utc::now(),
            };
            sink.emit_provider_health(ProviderHealthEvent {
                health: health.clone(),
            });
            return Ok(health);
        }
    }

    let router = state.classifier_router(None).map_err(|e| e.to_string())?;

    let started_at = Utc::now();
    let health = router
        .test_connection(&target_profile)
        .await
        .map_err(|e| e.to_string())?;

    emit_new_network_logs(state, sink, started_at);
    sink.emit_provider_health(ProviderHealthEvent {
        health: health.clone(),
    });
    Ok(health)
}

#[tauri::command]
pub async fn classify_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    classify_thread_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn classify_backlog(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ClassifyBacklogRequest,
) -> Result<ClassifyBacklogResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    classify_backlog_with_sink(&state, &sink, req, false).await
}

#[tauri::command]
pub async fn check_classifier_health(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    check_classifier_health_with_sink(&state, &sink, profile_id).await
}

pub fn list_sender_rules_with_state(
    state: &AppState,
    source: Option<String>,
    account_id: Option<String>,
) -> Result<Vec<SenderRule>, String> {
    let parsed_source = match source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            SenderRuleSource::parse(raw)
                .ok_or_else(|| format!("unknown sender rule source '{raw}'"))?,
        ),
        None => None,
    };
    let account_filter = account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    state
        .db
        .list_sender_rules(account_filter, parsed_source)
        .map_err(err_str)
}

pub fn upsert_sender_rule_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: UpsertSenderRule,
) -> Result<SenderRule, String> {
    let outcome = state.db.upsert_sender_rule(&req).map_err(err_str)?;
    if outcome.rule.source == SenderRuleSource::Correction {
        let refiled = state
            .db
            .refile_inbox_threads_for_sender_rule(
                outcome.rule.account_id.as_deref(),
                &outcome.rule.sender_key,
                outcome.rule.subject_pattern.as_deref(),
                &outcome.rule.category_id,
                None,
            )
            .map_err(err_str)?;
        for sib in refiled {
            let account_id = outcome
                .rule
                .account_id
                .clone()
                .or_else(|| {
                    storage::get_thread_account_id(&state.db, &sib.thread_id)
                        .ok()
                        .flatten()
                })
                .unwrap_or_default();
            sink.on_thread_updated(OpsThreadUpdatedEvent {
                account_id,
                thread_id: sib.thread_id,
                category_id: Some(outcome.rule.category_id.clone()),
                reason: "sender_rule_refiled".to_string(),
            });
        }
    }
    Ok(outcome.rule)
}

pub fn delete_sender_rule_with_state(state: &AppState, rule_id: String) -> Result<(), String> {
    state.db.delete_sender_rule(&rule_id).map_err(err_str)?;
    Ok(())
}

pub fn list_sender_bundle_prefs_with_state(
    state: &AppState,
) -> Result<Vec<SenderBundlePref>, String> {
    state.db.list_sender_bundle_prefs().map_err(err_str)
}

pub fn set_sender_bundle_enabled_with_state(
    state: &AppState,
    sender_key: String,
    enabled: bool,
    display_name: Option<String>,
) -> Result<SenderBundlePref, String> {
    state
        .db
        .set_sender_bundle_enabled(&sender_key, display_name.as_deref(), enabled)
        .map_err(err_str)
}

#[tauri::command]
pub async fn list_sender_rules(
    state: State<'_, AppState>,
    source: Option<String>,
    account_id: Option<String>,
) -> Result<Vec<SenderRule>, String> {
    state.ensure_storage_ready()?;
    list_sender_rules_with_state(&state, source, account_id)
}

#[tauri::command]
pub async fn upsert_sender_rule(
    app: AppHandle,
    state: State<'_, AppState>,
    req: UpsertSenderRule,
) -> Result<SenderRule, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    upsert_sender_rule_with_sink(&state, &sink, req)
}

#[tauri::command]
pub async fn delete_sender_rule(
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    delete_sender_rule_with_state(&state, rule_id)
}

#[tauri::command]
pub async fn list_sender_bundle_prefs(
    state: State<'_, AppState>,
) -> Result<Vec<SenderBundlePref>, String> {
    state.ensure_storage_ready()?;
    list_sender_bundle_prefs_with_state(&state)
}

#[tauri::command]
pub async fn set_sender_bundle_enabled(
    state: State<'_, AppState>,
    sender_key: String,
    enabled: bool,
    display_name: Option<String>,
) -> Result<SenderBundlePref, String> {
    state.ensure_storage_ready()?;
    set_sender_bundle_enabled_with_state(&state, sender_key, enabled, display_name)
}

// -----------------------------------------------------------------------------
// Natural-Language Smart Rules & Semantic Search Rerank (Decision 2)
// -----------------------------------------------------------------------------

pub fn list_smart_rules_with_state(
    state: &AppState,
    account_id: Option<String>,
) -> Result<Vec<SmartRule>, String> {
    state
        .db
        .list_smart_rules(account_id.as_deref(), false)
        .map_err(err_str)
}

pub fn create_smart_rule_with_state(
    state: &AppState,
    req: CreateSmartRuleRequest,
) -> Result<SmartRule, String> {
    state.db.create_smart_rule(&req).map_err(err_str)
}

pub fn update_smart_rule_with_state(
    state: &AppState,
    req: UpdateSmartRuleRequest,
) -> Result<SmartRule, String> {
    state.db.update_smart_rule(&req).map_err(err_str)
}

pub fn delete_smart_rule_with_state(state: &AppState, rule_id: String) -> Result<(), String> {
    state.db.delete_smart_rule(&rule_id).map_err(err_str)
}

pub async fn rerank_search_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: SemanticSearchRerankRequest,
) -> Result<SemanticSearchRerankResult, String> {
    let query = req.query.trim();
    if query.is_empty() {
        return Err("search query cannot be empty".to_string());
    }
    let router = state
        .classifier_router_for_inference(req.profile_id.as_deref())
        .map_err(|e| e.to_string())?;

    let limit = req
        .limit
        .unwrap_or(hearth_classify::MAX_SEARCH_RERANK_CANDIDATES as u32)
        .min(hearth_classify::MAX_SEARCH_RERANK_CANDIDATES as u32);

    // Pull local candidate threads (first matching FTS text, then recent inbox/all-mail fallback
    // so conceptual queries without exact keyword overlap still surface relevant threads!).
    let mut threads = state
        .db
        .query_threads(hearth_core::db::ThreadQuery {
            account_id: req.account_id.as_deref(),
            space_id: req.space_id.as_deref(),
            folder: req.folder.as_deref(),
            text: Some(query),
            limit,
            ..Default::default()
        })
        .map_err(err_str)?;

    if (threads.len() as u32) < limit {
        let mut seen: std::collections::HashSet<String> =
            threads.iter().map(|t| t.id.clone()).collect();
        let recent = state
            .db
            .query_threads(hearth_core::db::ThreadQuery {
                account_id: req.account_id.as_deref(),
                space_id: req.space_id.as_deref(),
                folder: req.folder.as_deref(),
                limit,
                ..Default::default()
            })
            .map_err(err_str)?;
        for t in recent {
            if threads.len() as u32 >= limit {
                break;
            }
            if seen.insert(t.id.clone()) {
                threads.push(t);
            }
        }
    }

    let candidates: Vec<SearchCandidateInput> = threads
        .iter()
        .map(|t| {
            let sender = t
                .participants
                .first()
                .map(|p| {
                    p.name
                        .as_deref()
                        .map(|n| format!("{n} <{}>", p.email))
                        .unwrap_or_else(|| p.email.clone())
                })
                .unwrap_or_default();
            SearchCandidateInput {
                thread_id: t.id.clone(),
                subject: t.subject.clone(),
                sender,
                snippet: t.snippet.clone(),
                date_hint: t.last_message_at.format("%Y-%m-%d").to_string(),
            }
        })
        .collect();

    let started_at = Utc::now();
    let report = router
        .rerank_search_candidates(query, &candidates)
        .await
        .map_err(|e| e.to_string())?;
    emit_new_network_logs(state, sink, started_at);

    let threads_by_id: std::collections::HashMap<String, hearth_core::Thread> = threads
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect();

    Ok(SemanticSearchRerankResult {
        provider_id: report.provider_id,
        model: report.model,
        latency_ms: report.latency_ms,
        leaves_device: report.leaves_device,
        input_tokens: report.input_tokens,
        ranked: report
            .ranked
            .into_iter()
            .map(|r| {
                let thread = threads_by_id.get(&r.thread_id).cloned();
                SemanticSearchRerankItem {
                    thread_id: r.thread_id,
                    score: r.score,
                    confidence: r.confidence,
                    thread,
                }
            })
            .collect(),
    })
}

#[tauri::command]
pub async fn list_smart_rules(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<Vec<SmartRule>, String> {
    state.ensure_storage_ready()?;
    list_smart_rules_with_state(&state, account_id)
}

#[tauri::command]
pub async fn create_smart_rule(
    state: State<'_, AppState>,
    req: CreateSmartRuleRequest,
) -> Result<SmartRule, String> {
    state.ensure_storage_ready()?;
    create_smart_rule_with_state(&state, req)
}

#[tauri::command]
pub async fn update_smart_rule(
    state: State<'_, AppState>,
    req: UpdateSmartRuleRequest,
) -> Result<SmartRule, String> {
    state.ensure_storage_ready()?;
    update_smart_rule_with_state(&state, req)
}

#[tauri::command]
pub async fn delete_smart_rule(
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    delete_smart_rule_with_state(&state, rule_id)
}

#[tauri::command]
pub async fn rerank_search(
    app: AppHandle,
    state: State<'_, AppState>,
    req: SemanticSearchRerankRequest,
) -> Result<SemanticSearchRerankResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    rerank_search_with_sink(&state, &sink, req).await
}

