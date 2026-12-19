//! Decision 2 / multi-question single-pass enrichment, shared-rubric inverted batching,
//! in-context personalization, and semantic search reranking.
//!
//! Leverages providers where `DecisionProvider::supports_multi_question()` is true
//! (`gemini_decision` and `jev` `/v1/systemone`), and unlocks inverted multi-email batching
//! (up to 30 emails per single HTTP call) + ordered `score` rubrics + multimodal inputs on
//! `gemini_decision` (`gemini-decision-2`).

use std::collections::BTreeMap;

use hearth_core::{
    DecisionAttachment, MultiDecisionAnswer, MultiDecisionQuestion, MultiDecisionRequest,
    MultiDecisionResponse, ThreadDecisionSignals,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::error::ClassifyResult;
use crate::providers::label_criterion_description;
use crate::router::{
    ClassificationOutcome, ClassifierRouter, ClassifyThreadOptions, ThreadClassificationResult,
};
use crate::rule_config::{
    category_id_for_slug, gmail_category_label_to_tab, normalize_category_slug,
    normalize_top_level_tab, normalize_updates_sub_label, CAT_NOTIFICATIONS, CAT_PRIMARY, CAT_SPAM,
    CAT_UPDATES, FALLBACK_MODEL_LABELS, UPDATES_SUB_LABELS,
};
use crate::rules::{
    build_model_input, evaluate_fallback_tab_rules, evaluate_needs_reply,
    evaluate_updates_sub_label_rules, is_bulk_or_noreply, resolve_gmail_category_for_input,
    ClassificationMode, ClassificationSource, RuleEvalOptions, RuleInput, SenderRuleSpec,
};

/// Ordered 5-level urgency rubric evaluated via Decision 2 `score` primitive (0.0..=4.0).
pub const URGENCY_SCORE_CRITERIA: &[&str] = &[
    "No urgency — FYI, newsletter, promotional marketing, or social digest.",
    "Low urgency — routine transactional update or casual note with no deadline.",
    "Moderate — normal work or personal conversation expecting a reply within a few days.",
    "High — explicit near-term deadline, time-bound scheduling, or blocking someone's work.",
    "Critical — immediate action required today, urgent blocker, or active security incident.",
];

/// Ordered 4-level relevance rubric for single-pass semantic inbox search reranking (0.0..=3.0).
pub const SEARCH_RELEVANCE_CRITERIA: &[&str] = &[
    "Unrelated — does not match what the user is searching for.",
    "Weak — tangential keyword overlap only, unlikely to be the target thread.",
    "Relevant — relates closely to the query topic, sender, or intent.",
    "Exact match — directly answers or matches the exact email the user is looking for.",
];

pub const NEEDS_REPLY_NOUL_INSTRUCTIONS: &str = "Is a real person directly waiting on your reply or action in this email? Calendar 'Accepted:' replies, brief thank-you or closure notes, pure FYI emails, and any bulk, marketing, newsletter, or automated no-reply notifications do NOT qualify.";
pub const PHISHING_NOUL_INSTRUCTIONS: &str = "Does this email show signs of phishing, credential harvesting, spoofed sender impersonation, fake invoice/delivery fee scam, or urgent wire/gift-card fraud?";
pub const DEADLINE_NOUL_INSTRUCTIONS: &str = "Does this email mention a concrete deadline, due date, appointment, flight departure, or time-bound scheduling request?";

/// Hard cap on total questions sent in one inverted batch request (Decision 2 supports 1,000;
/// stay comfortably below for headroom and low tail latency).
pub const MAX_QUESTIONS_PER_BATCH: usize = 900;
/// Maximum candidate threads scored in a single semantic search rerank call.
pub const MAX_SEARCH_RERANK_CANDIDATES: usize = 40;
/// Maximum recent user corrections injected into the shared in-context personalization header.
pub const MAX_IN_CONTEXT_CORRECTIONS: usize = 15;

/// User-defined natural-language Smart Rule passed to the classifier.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartRuleSpec {
    pub id: String,
    pub name: String,
    pub description: String,
    pub min_confidence: f64,
}

/// Concise summary of a user's recent manual category correction used for in-context
/// personalization (contains sender key/domain and target category only — never email bodies).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CorrectionExample {
    pub sender_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject_pattern: Option<String>,
    pub target_category: String,
}

/// One candidate thread in a [`ClassifierRouter::classify_threads_batch`] call.
#[derive(Debug, Clone)]
pub struct BatchClassifyItem {
    pub thread_id: String,
    pub input: RuleInput,
    pub options: ClassifyThreadOptions,
}

/// Provider capability summary for UI and backlog batching decisions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveClassifierCapabilities {
    pub supports_multi_question: bool,
    pub supports_score_questions: bool,
    pub supports_multimodal: bool,
    pub max_batch_emails: usize,
}

/// One local FTS5 search candidate passed to [`ClassifierRouter::rerank_search_candidates`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchCandidateInput {
    pub thread_id: String,
    pub subject: String,
    pub sender: String,
    pub snippet: String,
    pub date_hint: String,
}

/// One ranked thread returned by [`ClassifierRouter::rerank_search_candidates`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RankedSearchCandidate {
    pub thread_id: String,
    /// Expected relevance score (`0.0..=3.0`).
    pub score: f64,
    /// Spread-aware confidence (`0.0..=1.0`).
    pub confidence: f64,
}

/// Complete report returned by [`ClassifierRouter::rerank_search_candidates`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchRerankReport {
    pub provider_id: String,
    pub model: String,
    pub latency_ms: u64,
    pub leaves_device: bool,
    pub input_tokens: Option<u64>,
    pub ranked: Vec<RankedSearchCandidate>,
}

fn format_corrections_header(corrections: &[CorrectionExample]) -> String {
    if corrections.is_empty() {
        return String::new();
    }
    let mut lines = Vec::with_capacity(corrections.len().min(MAX_IN_CONTEXT_CORRECTIONS) + 1);
    lines.push(
        "USER PREFERENCES (RECENT MANUAL CORRECTIONS — generalize these preferences to similar senders):"
            .to_string(),
    );
    for ex in corrections.iter().take(MAX_IN_CONTEXT_CORRECTIONS) {
        let slug = ex
            .target_category
            .strip_prefix("cat-")
            .unwrap_or(&ex.target_category);
        match ex.subject_pattern.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(pat) => lines.push(format!(
                "- Sender matching '{}' (subject '{}') -> {}",
                ex.sender_key, pat, slug
            )),
            None => lines.push(format!("- Sender matching '{}' -> {}", ex.sender_key, slug)),
        }
    }
    lines.join("\n")
}

fn build_shared_rubric_header(
    context: Option<&Value>,
    include_tabs: bool,
    include_sub_labels: bool,
    corrections: &[CorrectionExample],
) -> String {
    let mut sections = Vec::new();
    if include_tabs {
        let mut lines = vec!["INBOX TAB DEFINITIONS:".to_string()];
        for lbl in FALLBACK_MODEL_LABELS {
            lines.push(format!("- {lbl}: {}", label_criterion_description(lbl, context)));
        }
        sections.push(lines.join("\n"));
    }
    if include_sub_labels {
        let mut lines = vec!["UPDATES SUB-LABEL DEFINITIONS:".to_string()];
        for lbl in UPDATES_SUB_LABELS {
            lines.push(format!("- {lbl}: {}", label_criterion_description(lbl, context)));
        }
        sections.push(lines.join("\n"));
    }
    let corr = format_corrections_header(corrections);
    if !corr.is_empty() {
        sections.push(corr);
    }
    sections.join("\n\n")
}

fn short_criteria_map(labels: &[&str]) -> BTreeMap<String, String> {
    labels
        .iter()
        .map(|l| ((*l).to_string(), (*l).to_string()))
        .collect()
}

fn full_criteria_map(labels: &[&str], context: Option<&Value>) -> BTreeMap<String, String> {
    labels
        .iter()
        .map(|l| ((*l).to_string(), label_criterion_description(l, context)))
        .collect()
}

fn extract_signals_from_answers(
    prefix: &str,
    answers: &BTreeMap<String, MultiDecisionAnswer>,
    smart_rules: &[SmartRuleSpec],
    is_spam: bool,
) -> Option<ThreadDecisionSignals> {
    let urg_key = format!("{prefix}urg");
    let phish_key = format!("{prefix}phish");
    let ddl_key = format!("{prefix}ddl");

    let (urgency_score, urgency_confidence) = match answers.get(&urg_key) {
        Some(ans) => (ans.score, Some(ans.confidence)),
        None => (None, None),
    };
    let phishing_risk = answers.get(&phish_key).and_then(|ans| ans.noul);
    let has_deadline = !is_spam
        && answers
            .get(&ddl_key)
            .and_then(|ans| ans.noul)
            .is_some_and(|p| p >= 0.65);

    let mut smart_rule_ids = Vec::new();
    if !is_spam {
        for (r_idx, rule) in smart_rules.iter().enumerate() {
            let sr_key = format!("{prefix}sr_{r_idx}");
            if let Some(prob) = answers.get(&sr_key).and_then(|ans| ans.noul) {
                if prob >= rule.min_confidence {
                    smart_rule_ids.push(rule.id.clone());
                }
            }
        }
    }

    let sig = ThreadDecisionSignals {
        urgency_score,
        urgency_confidence,
        phishing_risk,
        has_deadline,
        smart_rule_ids,
    };
    if sig.is_empty() {
        None
    } else {
        Some(sig)
    }
}

/// Applies model-predicted `needs_reply` probability strictly under Hearth Mail's deterministic
/// bulk/user-latest guard so bulk or no-reply mail can NEVER enter Needs Reply.
fn merge_model_needs_reply(
    input: &RuleInput,
    rule_nr: &crate::rules::NeedsReplyDecision,
    model_nr_prob: Option<f64>,
    is_spam: bool,
) -> (bool, Option<ClassificationSource>, String) {
    if is_spam {
        return (false, None, "needs_reply:spam_excluded".to_string());
    }
    // Preserve explicit sender rules, user-replied-last, and deterministic bulk guard!
    if rule_nr.matched_rule_id.is_some()
        || rule_nr.source == Some(ClassificationSource::SenderRule)
        || rule_nr.source == Some(ClassificationSource::BulkGuard)
        || input.latest_message_is_from_user
        || is_bulk_or_noreply(input)
    {
        return (
            rule_nr.needs_reply,
            if rule_nr.needs_reply { rule_nr.source } else { None },
            rule_nr.reason.clone(),
        );
    }
    if rule_nr.needs_reply {
        return (true, rule_nr.source, rule_nr.reason.clone());
    }
    if let Some(prob) = model_nr_prob {
        if prob >= 0.72 {
            return (
                true,
                Some(ClassificationSource::Model),
                format!("needs_reply:model_noul({prob:.2})"),
            );
        }
    }
    (false, None, rule_nr.reason.clone())
}

/// Intermediate per-thread pre-evaluation before batching.
struct PreparedBatchSlot<'a> {
    idx: usize,
    item: &'a BatchClassifyItem,
    /// If `Some`, top-level tab is already decided locally (Gmail category, sender rule, or deterministic rule).
    fixed_tab: Option<(String, ClassificationSource, Option<String>, String)>,
    /// If `Some`, Updates sub-label is already decided locally.
    fixed_sub: Option<(String, ClassificationSource, Option<String>, String)>,
    rule_nr: crate::rules::NeedsReplyDecision,
    needs_tab_model: bool,
    needs_sub_model: bool,
    needs_enrichment: bool,
}

impl ClassifierRouter {
    /// Reports multi-question, score-rubric, multimodal, and inverted-batch capabilities
    /// of the currently active classifier profile.
    pub fn active_provider_capabilities(&self) -> ActiveClassifierCapabilities {
        let active_id = &self.config.classifier.active;
        match self.get_profile(active_id) {
            Ok(profile) => ActiveClassifierCapabilities {
                supports_multi_question: profile.provider.supports_multi_question(),
                supports_score_questions: profile.provider.supports_score_questions(),
                supports_multimodal: profile.provider.supports_multimodal(),
                max_batch_emails: profile.provider.max_batch_emails(),
            },
            Err(_) => ActiveClassifierCapabilities {
                supports_multi_question: false,
                supports_score_questions: false,
                supports_multimodal: false,
                max_batch_emails: 1,
            },
        }
    }

    /// Executes a single-pass multi-question request through the active classifier profile
    /// (enforcing `local_only_mode`, timeout, and cloud approval policies).
    pub async fn decide_multi_active(
        &self,
        req: MultiDecisionRequest,
    ) -> ClassifyResult<MultiDecisionResponse> {
        let active_id = self.config.classifier.active.clone();
        let profile = self.get_profile(&active_id)?;
        if self.config.privacy.local_only_mode && profile.badge.is_cloud {
            return Err(crate::error::ClassifyError::LocalOnlyModeBlocked {
                profile_id: active_id,
                host: profile.badge.host.clone(),
            });
        }
        if !profile.provider.supports_multi_question() {
            return Err(crate::error::ClassifyError::Core(
                hearth_core::HearthError::Unsupported(format!(
                    "classifier profile '{active_id}' does not support multi-question decisions"
                )),
            ));
        }
        let timeout_ms = self.config.classifier.timeout_ms.max(4_000);
        let fut = profile.provider.decide_multi(req);
        match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), fut).await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(err)) => Err(crate::error::ClassifyError::Core(err)),
            Err(_) => Err(crate::error::ClassifyError::Core(
                hearth_core::HearthError::Provider {
                    provider: active_id,
                    message: format!("multi-decision request timed out after {timeout_ms}ms"),
                },
            )),
        }
    }

    /// Runs single-pass multi-question classification for ONE email when the active provider
    /// supports `decide_multi` (eliminates the 2nd Updates sub-label round-trip and returns
    /// `urgency`, `phishing_risk`, `has_deadline`, `smart_rule_ids`, and bulk-guarded `needs_reply`).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn try_single_email_multi_pass(
        &self,
        input: &RuleInput,
        sender_rules: &[SenderRuleSpec],
        fixed_tab: Option<(&str, ClassificationSource, Option<String>, &str)>,
        fixed_sub: Option<(&str, ClassificationSource, Option<String>, &str)>,
        rule_nr: &crate::rules::NeedsReplyDecision,
        smart_rules: &[SmartRuleSpec],
        recent_corrections: &[CorrectionExample],
        attachments: &[DecisionAttachment],
        context: Option<&Value>,
    ) -> Option<ThreadClassificationResult> {
        let caps = self.active_provider_capabilities();
        if !caps.supports_multi_question {
            return None;
        }
        let active_id = self.config.classifier.active.clone();
        let active_profile = self.get_profile(&active_id).ok()?;
        if self.config.privacy.local_only_mode && active_profile.badge.is_cloud {
            return None;
        }

        let need_tab = fixed_tab.is_none();
        let need_sub = fixed_sub.is_none()
            && (need_tab
                || fixed_tab
                    .as_ref()
                    .is_some_and(|(t, _, _, _)| *t == CAT_UPDATES));

        let mut questions: BTreeMap<String, MultiDecisionQuestion> = BTreeMap::new();
        if need_tab {
            questions.insert(
                "tab".to_string(),
                MultiDecisionQuestion::Choice {
                    instructions: "Which inbox tab best matches this thread? Choose one of: primary, social, promotions, updates, forums, or spam (use 'spam' only for unsolicited bulk junk, phishing, scams, or spoofed senders).".to_string(),
                    criteria: full_criteria_map(&FALLBACK_MODEL_LABELS, context),
                },
            );
        }
        if need_sub {
            questions.insert(
                "sub".to_string(),
                MultiDecisionQuestion::Choice {
                    instructions: "If this thread is an automated update, which Updates sub-label best matches? Choose one of: receipts, shipping, security, notifications.".to_string(),
                    criteria: full_criteria_map(&UPDATES_SUB_LABELS, context),
                },
            );
        }
        if !is_bulk_or_noreply(input) && !input.latest_message_is_from_user {
            questions.insert(
                "nr".to_string(),
                MultiDecisionQuestion::Noul {
                    instructions: NEEDS_REPLY_NOUL_INSTRUCTIONS.to_string(),
                },
            );
        }
        if caps.supports_score_questions {
            questions.insert(
                "urg".to_string(),
                MultiDecisionQuestion::Score {
                    instructions: "Rate the time-sensitivity and urgency of this email for the recipient.".to_string(),
                    criteria: URGENCY_SCORE_CRITERIA.iter().map(|s| (*s).to_string()).collect(),
                },
            );
        }
        questions.insert(
            "phish".to_string(),
            MultiDecisionQuestion::Noul {
                instructions: PHISHING_NOUL_INSTRUCTIONS.to_string(),
            },
        );
        questions.insert(
            "ddl".to_string(),
            MultiDecisionQuestion::Noul {
                instructions: DEADLINE_NOUL_INSTRUCTIONS.to_string(),
            },
        );
        for (r_idx, rule) in smart_rules.iter().enumerate() {
            questions.insert(
                format!("sr_{r_idx}"),
                MultiDecisionQuestion::Noul {
                    instructions: format!(
                        "Does this email match the user's Smart Rule '{}'? Criteria: {}",
                        rule.name, rule.description
                    ),
                },
            );
        }

        let base_input = build_model_input(input);
        let corr_hdr = format_corrections_header(recent_corrections);
        let full_input = if corr_hdr.is_empty() {
            base_input
        } else {
            format!("{corr_hdr}\n\n---\n\n{base_input}")
        };

        let multi_attachments = if caps.supports_multimodal {
            attachments.to_vec()
        } else {
            Vec::new()
        };

        let resp = self
            .decide_multi_active(MultiDecisionRequest {
                request_id: Uuid::new_v4().to_string(),
                input_text: full_input,
                questions,
                attachments: multi_attachments,
            })
            .await
            .ok()?;

        Some(self.assemble_result_from_multi(
            "",
            input,
            sender_rules,
            fixed_tab.map(|(t, s, m, r)| (t.to_string(), s, m, r.to_string())),
            fixed_sub.map(|(t, s, m, r)| (t.to_string(), s, m, r.to_string())),
            rule_nr,
            smart_rules,
            &resp,
        ))
    }

    /// Classifies a batch of inbox/backlog threads using **shared-rubric inverted batching**
    /// when the active provider supports `max_batch_emails() > 1` (e.g. `gemini-decision-2`,
    /// up to 30 emails per single `POST /v1beta/decisions` call), with automatic per-thread
    /// fallback on any error or for non-batch providers.
    pub async fn classify_threads_batch(
        &self,
        items: &[BatchClassifyItem],
        sender_rules: &[SenderRuleSpec],
        smart_rules: &[SmartRuleSpec],
        recent_corrections: &[CorrectionExample],
        context: Option<&Value>,
    ) -> Vec<ClassifyResult<ThreadClassificationResult>> {
        if items.is_empty() {
            return Vec::new();
        }

        let caps = self.active_provider_capabilities();
        let active_id = self.config.classifier.active.clone();
        let active_is_cloud = self
            .get_profile(&active_id)
            .map(|p| p.badge.is_cloud)
            .unwrap_or(false);
        let cloud_blocked = self.config.privacy.local_only_mode && active_is_cloud;

        // If the active provider does not support inverted batching (or cloud is blocked),
        // fall back cleanly to per-thread `classify_thread`.
        if caps.max_batch_emails <= 1 || !caps.supports_multi_question || cloud_blocked {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let mut opts = item.options.clone();
                if opts.smart_rules.is_empty() && !smart_rules.is_empty() {
                    opts.smart_rules = smart_rules.to_vec();
                }
                if opts.recent_corrections.is_empty() && !recent_corrections.is_empty() {
                    opts.recent_corrections = recent_corrections.to_vec();
                }
                out.push(
                    self.classify_thread(&item.input, sender_rules, opts, context.cloned())
                        .await,
                );
            }
            return out;
        }

        let rule_opts = RuleEvalOptions::default();
        let mut results: Vec<Option<ClassifyResult<ThreadClassificationResult>>> =
            (0..items.len()).map(|_| None).collect();
        let mut model_slots: Vec<PreparedBatchSlot<'_>> = Vec::new();

        // Phase 1: Run deterministic local rules & Gmail tab resolution across all candidates.
        for (idx, item) in items.iter().enumerate() {
            let mut fixed_tab: Option<(String, ClassificationSource, Option<String>, String)> = None;
            let mut fixed_sub: Option<(String, ClassificationSource, Option<String>, String)> = None;
            let mut is_spam = false;

            // Provider/Gmail Spam always wins with zero model calls.
            if item.input.has_label("SPAM") {
                results[idx] = Some(Ok(ThreadClassificationResult {
                    category: CAT_SPAM.to_string(),
                    category_id: category_id_for_slug(CAT_SPAM),
                    source: ClassificationSource::GmailSpam,
                    sub_category: None,
                    sub_category_id: None,
                    sub_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    needs_reply_reason: "needs_reply:spam_excluded".to_string(),
                    sub_matched_rule_id: None,
                    needs_reply_matched_rule_id: None,
                    confidence: 1.0,
                    provider_id: "gmail-spam".to_string(),
                    matched_rule_id: None,
                    reason: "gmail_spam".to_string(),
                    called_model: false,
                    leaves_device: false,
                    model_outcome: None,
                    decision_signals: None,
                }));
                continue;
            }

            match item.options.mode {
                ClassificationMode::GmailCategories => {
                    let gmail_tab = item
                        .options
                        .resolved_gmail_category
                        .as_deref()
                        .and_then(|raw| {
                            gmail_category_label_to_tab(raw).or_else(|| normalize_top_level_tab(raw))
                        })
                        .or_else(|| {
                            resolve_gmail_category_for_input(
                                item.options.latest_message_label_ids.as_deref(),
                                &item.input.label_ids,
                            )
                        });
                    if let Some(tab) = gmail_tab {
                        fixed_tab = Some((
                            tab.to_string(),
                            ClassificationSource::GmailCategory,
                            None,
                            format!("gmail_category:{tab}"),
                        ));
                    } else {
                        fixed_tab = Some((
                            CAT_PRIMARY.to_string(),
                            ClassificationSource::Fallback,
                            None,
                            "gmail_category:missing_fallback_primary".to_string(),
                        ));
                    }
                }
                ClassificationMode::LocalFallback => {
                    if let Some(dec) = evaluate_fallback_tab_rules(&item.input, sender_rules) {
                        if dec.tab == CAT_SPAM {
                            is_spam = true;
                        }
                        if let Some(sub_slug) = dec.sub_category {
                            fixed_sub = Some((
                                sub_slug,
                                dec.sub_source.unwrap_or(dec.source),
                                dec.matched_rule_id.clone(),
                                dec.reason.clone(),
                            ));
                        }
                        fixed_tab = Some((dec.tab, dec.source, dec.matched_rule_id, dec.reason));
                    }
                }
            }

            if is_spam {
                let (tab, src, matched, reason) = fixed_tab.unwrap();
                results[idx] = Some(Ok(ThreadClassificationResult {
                    category: tab.clone(),
                    category_id: category_id_for_slug(&tab),
                    source: src,
                    sub_category: None,
                    sub_category_id: None,
                    sub_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    needs_reply_reason: "needs_reply:spam_excluded".to_string(),
                    sub_matched_rule_id: None,
                    needs_reply_matched_rule_id: None,
                    confidence: 1.0,
                    provider_id: if src == ClassificationSource::GmailSpam {
                        "gmail-spam".to_string()
                    } else {
                        "rules".to_string()
                    },
                    matched_rule_id: matched,
                    reason,
                    called_model: false,
                    leaves_device: false,
                    model_outcome: None,
                    decision_signals: None,
                }));
                continue;
            }

            let rule_nr = evaluate_needs_reply(&item.input, sender_rules, rule_opts);

            if fixed_tab.as_ref().is_some_and(|(t, _, _, _)| t == CAT_UPDATES)
                && fixed_sub.is_none()
            {
                if let Some(sub_dec) = evaluate_updates_sub_label_rules(&item.input, sender_rules) {
                    fixed_sub = Some((
                        sub_dec.category,
                        sub_dec.source,
                        sub_dec.matched_rule_id,
                        sub_dec.reason,
                    ));
                }
            }

            let needs_tab_model = fixed_tab.is_none();
            let needs_sub_model = fixed_sub.is_none()
                && (needs_tab_model
                    || fixed_tab.as_ref().is_some_and(|(t, _, _, _)| t == CAT_UPDATES));
            let wants_enrichment = item.options.enrich_signals || !smart_rules.is_empty();

            if !needs_tab_model && !needs_sub_model && !wants_enrichment {
                // Fully decided locally with 0 model calls!
                let (tab, tab_src, tab_matched, tab_reason) = fixed_tab.unwrap();
                let (sub_cat, sub_id, sub_src, sub_matched, combined_reason) =
                    if tab == CAT_UPDATES {
                        if let Some((s, ss, sm, sr)) = fixed_sub {
                            (
                                Some(s.clone()),
                                Some(category_id_for_slug(&s)),
                                Some(ss),
                                sm,
                                format!("{tab_reason};{sr}"),
                            )
                        } else {
                            (None, None, None, None, tab_reason)
                        }
                    } else {
                        (None, None, None, None, tab_reason)
                    };
                let matched = tab_matched
                    .or_else(|| sub_matched.clone())
                    .or_else(|| rule_nr.matched_rule_id.clone());
                results[idx] = Some(Ok(ThreadClassificationResult {
                    category: tab.clone(),
                    category_id: category_id_for_slug(&tab),
                    source: tab_src,
                    sub_category: sub_cat,
                    sub_category_id: sub_id,
                    sub_source: sub_src,
                    needs_reply: rule_nr.needs_reply,
                    needs_reply_source: if rule_nr.needs_reply {
                        rule_nr.source
                    } else {
                        None
                    },
                    needs_reply_reason: rule_nr.reason,
                    sub_matched_rule_id: sub_matched,
                    needs_reply_matched_rule_id: rule_nr.matched_rule_id,
                    confidence: 1.0,
                    provider_id: if tab_src == ClassificationSource::GmailCategory {
                        "gmail-category".to_string()
                    } else {
                        "rules".to_string()
                    },
                    matched_rule_id: matched,
                    reason: combined_reason,
                    called_model: false,
                    leaves_device: false,
                    model_outcome: None,
                    decision_signals: None,
                }));
                continue;
            }

            model_slots.push(PreparedBatchSlot {
                idx,
                item,
                fixed_tab,
                fixed_sub,
                rule_nr,
                needs_tab_model,
                needs_sub_model,
                needs_enrichment: wants_enrichment || needs_tab_model || needs_sub_model,
            });
        }

        // Phase 2: Pack all model-needing threads into shared-rubric inverted batches!
        let questions_per_email = (5 + smart_rules.len()).max(1);
        let max_by_q = (MAX_QUESTIONS_PER_BATCH / questions_per_email).max(1);
        let chunk_size = caps.max_batch_emails.min(max_by_q).max(1);

        for chunk in model_slots.chunks(chunk_size) {
            let include_tabs = chunk.iter().any(|s| s.needs_tab_model);
            let include_subs = chunk.iter().any(|s| s.needs_sub_model);
            let header = build_shared_rubric_header(
                context,
                include_tabs,
                include_subs,
                recent_corrections,
            );

            let mut blocks = Vec::with_capacity(chunk.len() + 1);
            if !header.is_empty() {
                blocks.push(header);
            }

            let mut questions: BTreeMap<String, MultiDecisionQuestion> = BTreeMap::new();
            let short_tabs = short_criteria_map(&FALLBACK_MODEL_LABELS);
            let short_subs = short_criteria_map(&UPDATES_SUB_LABELS);
            let urgency_vec: Vec<String> =
                URGENCY_SCORE_CRITERIA.iter().map(|s| (*s).to_string()).collect();

            for (pos, slot) in chunk.iter().enumerate() {
                let email_num = pos + 1;
                let prefix = format!("e{email_num}_");
                blocks.push(format!(
                    "[EMAIL #{email_num}]\n{}",
                    build_model_input(&slot.item.input)
                ));

                if slot.needs_tab_model {
                    questions.insert(
                        format!("{prefix}tab"),
                        MultiDecisionQuestion::Choice {
                            instructions: format!(
                                "Choose the inbox tab for ONLY [EMAIL #{email_num}] using the tab definitions above."
                            ),
                            criteria: short_tabs.clone(),
                        },
                    );
                }
                if slot.needs_sub_model {
                    questions.insert(
                        format!("{prefix}sub"),
                        MultiDecisionQuestion::Choice {
                            instructions: format!(
                                "Choose the Updates sub-label for ONLY [EMAIL #{email_num}] using the sub-label definitions above."
                            ),
                            criteria: short_subs.clone(),
                        },
                    );
                }
                if slot.needs_enrichment {
                    if !is_bulk_or_noreply(&slot.item.input)
                        && !slot.item.input.latest_message_is_from_user
                    {
                        questions.insert(
                            format!("{prefix}nr"),
                            MultiDecisionQuestion::Noul {
                                instructions: format!(
                                    "For ONLY [EMAIL #{email_num}]: {NEEDS_REPLY_NOUL_INSTRUCTIONS}"
                                ),
                            },
                        );
                    }
                    if caps.supports_score_questions {
                        questions.insert(
                            format!("{prefix}urg"),
                            MultiDecisionQuestion::Score {
                                instructions: format!(
                                    "Rate urgency for ONLY [EMAIL #{email_num}]."
                                ),
                                criteria: urgency_vec.clone(),
                            },
                        );
                    }
                    questions.insert(
                        format!("{prefix}phish"),
                        MultiDecisionQuestion::Noul {
                            instructions: format!(
                                "For ONLY [EMAIL #{email_num}]: {PHISHING_NOUL_INSTRUCTIONS}"
                            ),
                        },
                    );
                    questions.insert(
                        format!("{prefix}ddl"),
                        MultiDecisionQuestion::Noul {
                            instructions: format!(
                                "For ONLY [EMAIL #{email_num}]: {DEADLINE_NOUL_INSTRUCTIONS}"
                            ),
                        },
                    );
                    for (r_idx, rule) in smart_rules.iter().enumerate() {
                        questions.insert(
                            format!("{prefix}sr_{r_idx}"),
                            MultiDecisionQuestion::Noul {
                                instructions: format!(
                                    "Does ONLY [EMAIL #{email_num}] match Smart Rule '{}'? Criteria: {}",
                                    rule.name, rule.description
                                ),
                            },
                        );
                    }
                }
            }

            let req = MultiDecisionRequest {
                request_id: Uuid::new_v4().to_string(),
                input_text: blocks.join("\n\n---\n\n"),
                questions,
                attachments: Vec::new(),
            };

            match self.decide_multi_active(req).await {
                Ok(resp) => {
                    for (pos, slot) in chunk.iter().enumerate() {
                        let prefix = format!("e{}_", pos + 1);
                        let res = self.assemble_result_from_multi(
                            &prefix,
                            &slot.item.input,
                            sender_rules,
                            slot.fixed_tab.clone(),
                            slot.fixed_sub.clone(),
                            &slot.rule_nr,
                            smart_rules,
                            &resp,
                        );
                        results[slot.idx] = Some(Ok(res));
                    }
                }
                Err(_) => {
                    // Graceful degradation: fall back to individual `classify_thread` calls.
                    for slot in chunk {
                        let mut opts = slot.item.options.clone();
                        opts.smart_rules = smart_rules.to_vec();
                        opts.recent_corrections = recent_corrections.to_vec();
                        results[slot.idx] = Some(
                            self.classify_thread(
                                &slot.item.input,
                                sender_rules,
                                opts,
                                context.cloned(),
                            )
                            .await,
                        );
                    }
                }
            }
        }

        results
            .into_iter()
            .map(|r| {
                r.unwrap_or_else(|| {
                    Err(crate::error::ClassifyError::Core(
                        hearth_core::HearthError::Provider {
                            provider: active_id.clone(),
                            message: "batch slot missing result".to_string(),
                        },
                    ))
                })
            })
            .collect()
    }

    /// Reranks up to 40 local FTS5 search candidates against a natural-language user query
    /// in ONE single-pass `score` rubric call (`gemini-decision-2`).
    pub async fn rerank_search_candidates(
        &self,
        user_query: &str,
        candidates: &[SearchCandidateInput],
    ) -> ClassifyResult<SearchRerankReport> {
        let query = user_query.trim();
        let active_id = self.config.classifier.active.clone();
        let profile = self.get_profile(&active_id)?;

        if self.config.privacy.local_only_mode && profile.badge.is_cloud {
            return Err(crate::error::ClassifyError::LocalOnlyModeBlocked {
                profile_id: active_id,
                host: profile.badge.host.clone(),
            });
        }
        if !profile.provider.supports_score_questions() {
            return Err(crate::error::ClassifyError::Core(
                hearth_core::HearthError::Unsupported(format!(
                    "classifier profile '{active_id}' does not support semantic search reranking (requires a Decision 2 score-capable profile)"
                )),
            ));
        }

        let capped: Vec<&SearchCandidateInput> =
            candidates.iter().take(MAX_SEARCH_RERANK_CANDIDATES).collect();
        if capped.is_empty() || query.is_empty() {
            return Ok(SearchRerankReport {
                provider_id: active_id.clone(),
                model: self
                    .config
                    .classifier
                    .profiles
                    .get(&active_id)
                    .and_then(|p| p.model.clone())
                    .unwrap_or_else(|| "gemini-decision-2".to_string()),
                latency_ms: 0,
                leaves_device: profile.provider.leaves_device(),
                input_tokens: Some(0),
                ranked: Vec::new(),
            });
        }

        let mut blocks = vec![format!("USER SEARCH QUERY: {query}")];
        let mut questions: BTreeMap<String, MultiDecisionQuestion> = BTreeMap::new();
        let criteria: Vec<String> = SEARCH_RELEVANCE_CRITERIA
            .iter()
            .map(|s| (*s).to_string())
            .collect();

        for (idx, cand) in capped.iter().enumerate() {
            let num = idx + 1;
            let snip: String = cand.snippet.chars().take(280).collect();
            blocks.push(format!(
                "[CANDIDATE #{num}]\nFrom: {}\nDate: {}\nSubject: {}\nSnippet: {}",
                cand.sender.trim(),
                cand.date_hint.trim(),
                cand.subject.trim(),
                snip.trim()
            ));
            questions.insert(
                format!("c{num}"),
                MultiDecisionQuestion::Score {
                    instructions: format!(
                        "How relevant is ONLY [CANDIDATE #{num}] to the USER SEARCH QUERY above?"
                    ),
                    criteria: criteria.clone(),
                },
            );
        }

        let resp = self
            .decide_multi_active(MultiDecisionRequest {
                request_id: Uuid::new_v4().to_string(),
                input_text: blocks.join("\n\n---\n\n"),
                questions,
                attachments: Vec::new(),
            })
            .await?;

        let mut ranked: Vec<RankedSearchCandidate> = capped
            .iter()
            .enumerate()
            .map(|(idx, cand)| {
                let key = format!("c{}", idx + 1);
                let (score, confidence) = resp
                    .answers
                    .get(&key)
                    .map(|a| (a.score.unwrap_or(0.0), a.confidence))
                    .unwrap_or((0.0, 0.0));
                RankedSearchCandidate {
                    thread_id: cand.thread_id.clone(),
                    score,
                    confidence,
                }
            })
            .collect();

        ranked.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.confidence.total_cmp(&a.confidence))
        });

        Ok(SearchRerankReport {
            provider_id: resp.provider_id,
            model: resp.model,
            latency_ms: resp.latency_ms,
            leaves_device: resp.leaves_device,
            input_tokens: resp.input_tokens,
            ranked,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn assemble_result_from_multi(
        &self,
        prefix: &str,
        input: &RuleInput,
        _sender_rules: &[SenderRuleSpec],
        fixed_tab: Option<(String, ClassificationSource, Option<String>, String)>,
        fixed_sub: Option<(String, ClassificationSource, Option<String>, String)>,
        rule_nr: &crate::rules::NeedsReplyDecision,
        smart_rules: &[SmartRuleSpec],
        resp: &MultiDecisionResponse,
    ) -> ThreadClassificationResult {
        let min_conf = self.config.classifier.min_confidence;
        let tab_ans = resp.answers.get(&format!("{prefix}tab"));
        let sub_ans = resp.answers.get(&format!("{prefix}sub"));
        let nr_prob = resp.answers.get(&format!("{prefix}nr")).and_then(|a| a.noul);

        let (final_tab, tab_src, tab_matched, tab_reason, primary_conf, direct_sub_from_tab) =
            if let Some((t, s, m, r)) = fixed_tab {
                (t, s, m, r, 1.0, None)
            } else if let Some(ans) = tab_ans {
                if ans.confidence >= min_conf {
                    if let Some(raw_choice) = ans.choice.as_deref() {
                        if normalize_category_slug(raw_choice) == Some(CAT_SPAM) {
                            (
                                CAT_SPAM.to_string(),
                                ClassificationSource::Model,
                                None,
                                "model:multi".to_string(),
                                ans.confidence,
                                None,
                            )
                        } else if let Some(direct_sub) = normalize_updates_sub_label(raw_choice) {
                            (
                                CAT_UPDATES.to_string(),
                                ClassificationSource::Model,
                                None,
                                "model:multi".to_string(),
                                ans.confidence,
                                Some(direct_sub.to_string()),
                            )
                        } else if let Some(tab) = normalize_top_level_tab(raw_choice) {
                            (
                                tab.to_string(),
                                ClassificationSource::Model,
                                None,
                                "model:multi".to_string(),
                                ans.confidence,
                                None,
                            )
                        } else {
                            (
                                CAT_PRIMARY.to_string(),
                                ClassificationSource::Fallback,
                                None,
                                "fallback:unrecognized_model_label".to_string(),
                                ans.confidence,
                                None,
                            )
                        }
                    } else {
                        (
                            CAT_PRIMARY.to_string(),
                            ClassificationSource::Fallback,
                            None,
                            "fallback:below_min_confidence".to_string(),
                            ans.confidence,
                            None,
                        )
                    }
                } else {
                    (
                        CAT_PRIMARY.to_string(),
                        ClassificationSource::Fallback,
                        None,
                        "fallback:below_min_confidence".to_string(),
                        ans.confidence,
                        None,
                    )
                }
            } else {
                (
                    CAT_PRIMARY.to_string(),
                    ClassificationSource::Fallback,
                    None,
                    "fallback:missing_model_answer".to_string(),
                    0.0,
                    None,
                )
            };

        let is_spam = final_tab == CAT_SPAM;
        let signals = extract_signals_from_answers(prefix, &resp.answers, smart_rules, is_spam);
        let (needs_reply, needs_reply_source, needs_reply_reason) =
            merge_model_needs_reply(input, rule_nr, nr_prob, is_spam);

        let (sub_category, sub_category_id, sub_source, sub_matched, final_reason, final_conf) =
            if final_tab == CAT_UPDATES {
                if let Some((s, ss, sm, sr)) = fixed_sub {
                    (
                        Some(s.clone()),
                        Some(category_id_for_slug(&s)),
                        Some(ss),
                        sm,
                        format!("{tab_reason};{sr}"),
                        primary_conf,
                    )
                } else if let Some(ds) = direct_sub_from_tab {
                    (
                        Some(ds.clone()),
                        Some(category_id_for_slug(&ds)),
                        Some(ClassificationSource::Model),
                        None,
                        format!("{tab_reason};model:multi_sub"),
                        primary_conf,
                    )
                } else if let Some(ans) = sub_ans {
                    if ans.confidence >= min_conf {
                        if let Some(sub) =
                            ans.choice.as_deref().and_then(normalize_updates_sub_label)
                        {
                            (
                                Some(sub.to_string()),
                                Some(category_id_for_slug(sub)),
                                Some(ClassificationSource::Model),
                                None,
                                format!("{tab_reason};model:multi_sub"),
                                ans.confidence,
                            )
                        } else {
                            (
                                Some(CAT_NOTIFICATIONS.to_string()),
                                Some(category_id_for_slug(CAT_NOTIFICATIONS)),
                                Some(ClassificationSource::Fallback),
                                None,
                                format!("{tab_reason};fallback:unrecognized_sub_label"),
                                ans.confidence,
                            )
                        }
                    } else {
                        (
                            Some(CAT_NOTIFICATIONS.to_string()),
                            Some(category_id_for_slug(CAT_NOTIFICATIONS)),
                            Some(ClassificationSource::Fallback),
                            None,
                            format!("{tab_reason};fallback:below_min_confidence"),
                            ans.confidence,
                        )
                    }
                } else {
                    (
                        Some(CAT_NOTIFICATIONS.to_string()),
                        Some(category_id_for_slug(CAT_NOTIFICATIONS)),
                        Some(ClassificationSource::Fallback),
                        None,
                        format!("{tab_reason};fallback:missing_sub_answer"),
                        primary_conf,
                    )
                }
            } else {
                (None, None, None, None, tab_reason, primary_conf)
            };

        let active_badge = self
            .get_profile(&resp.provider_id)
            .map(|p| p.badge.clone())
            .unwrap_or_else(|_| hearth_core::offline_privacy_badge());
        let synth_outcome = ClassificationOutcome {
            response: hearth_core::DecisionResponse {
                request_id: resp.request_id.clone(),
                provider_id: resp.provider_id.clone(),
                model: resp.model.clone(),
                label: Some(final_tab.clone()),
                confidence: final_conf,
                scores: tab_ans
                    .or(sub_ans)
                    .map(|a| a.probabilities.clone())
                    .unwrap_or_default(),
                raw_score: signals.as_ref().and_then(|s| s.urgency_score),
                latency_ms: resp.latency_ms,
                leaves_device: resp.leaves_device,
            },
            assigned_category: Some(final_tab.clone()),
            privacy_badge: active_badge,
            used_fallback: false,
            attempted_profiles: vec![resp.provider_id.clone()],
        };

        let matched = tab_matched
            .or_else(|| sub_matched.clone())
            .or_else(|| rule_nr.matched_rule_id.clone());

        ThreadClassificationResult {
            category: final_tab.clone(),
            category_id: category_id_for_slug(&final_tab),
            source: tab_src,
            sub_category,
            sub_category_id,
            sub_source,
            needs_reply,
            needs_reply_source,
            needs_reply_reason,
            sub_matched_rule_id: sub_matched,
            needs_reply_matched_rule_id: rule_nr.matched_rule_id.clone(),
            confidence: final_conf,
            provider_id: resp.provider_id.clone(),
            matched_rule_id: matched,
            reason: final_reason,
            called_model: true,
            leaves_device: resp.leaves_device,
            model_outcome: Some(synth_outcome),
            decision_signals: signals,
        }
    }
}
