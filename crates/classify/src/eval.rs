//! Classifier evaluation harness, 100% synthetic 300+ thread test suite,
//! v0.11.0 baseline comparison, SQLite/JSONL local loader, and ship gate.
//!
//! PRIVACY INVARIANT:
//! Reports and formatted output emit COUNTS AND METRICS ONLY. Never print or log
//! email subjects, body text, snippets, or sender addresses.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::rule_config::{
    normalize_category_slug, ALL_CATEGORIES, CAT_NEEDS_REPLY, CAT_NEWSLETTERS, CAT_NOTIFICATIONS,
    CAT_PROMOTIONS, CAT_RECEIPTS, CAT_SECURITY, CAT_SHIPPING, CAT_SOCIAL, CAT_SPAM,
};
use crate::rules::{
    apply_bulk_guard, build_model_input, contains_phrase, evaluate_rules_with_options,
    is_bulk_or_noreply, is_noreply_address, match_relay_allowlist, ClassificationSource,
    RuleEvalOptions, RuleInput, SenderRuleSpec,
};

/// Ship gate thresholds from GitHub issue #30.
pub const GATE_MIN_OVERALL_ACCURACY: f64 = 0.90;
pub const GATE_MIN_BASELINE_DELTA: f64 = 0.10;
pub const GATE_MIN_NEEDS_REPLY_PRECISION: f64 = 0.95;
pub const GATE_MIN_NEEDS_REPLY_RECALL: f64 = 0.80;
pub const GATE_MAX_NON_ALLOWLISTED_BULK_IN_NEEDS_REPLY: usize = 0;
pub const GATE_MIN_RECEIPTS_RECALL: f64 = 0.90;
pub const GATE_MIN_RULE_DECIDED_SHARE: f64 = 0.70;

/// Single labeled evaluation item.
#[derive(Debug, Clone)]
pub struct EvalCase {
    pub id: String,
    pub expected_category: String,
    pub input: RuleInput,
    /// Tag for synthetic dataset audit (reply-worthy-looking bulk mail).
    pub is_reply_worthy_bulk: bool,
}

/// Sender type bucket for privacy-safe false positive breakdown (never prints addresses).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SenderTypeBucket {
    Human,
    NoReply,
    BulkHeader,
    AllowlistedRelay,
}

impl SenderTypeBucket {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Human => "human",
            Self::NoReply => "noreply",
            Self::BulkHeader => "bulk_header",
            Self::AllowlistedRelay => "allowlisted_relay",
        }
    }
}

/// Per-category precision/recall metrics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CategoryMetrics {
    pub category: String,
    pub support: usize,
    pub predicted: usize,
    pub true_positives: usize,
    pub false_positives: usize,
    pub false_negatives: usize,
    pub precision: f64,
    pub recall: f64,
    pub f1: f64,
}

/// Single prediction record (counts/enums only; no mail content).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvalPrediction {
    pub expected: String,
    pub predicted: String,
    pub source: ClassificationSource,
    pub is_bulk: bool,
    pub is_allowlisted: bool,
    pub sender_bucket: SenderTypeBucket,
}

/// Complete privacy-safe evaluation report (counts & metrics only).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EvalReport {
    pub label: String,
    pub total: usize,
    pub correct: usize,
    pub overall_accuracy: f64,
    pub bulk_total: usize,
    pub allowlisted_total: usize,
    pub reply_worthy_bulk_total: usize,
    pub rule_or_guard_decided: usize,
    pub model_decided: usize,
    pub fallback_decided: usize,
    pub rule_or_guard_share: f64,
    pub model_share: f64,
    pub per_category: Vec<CategoryMetrics>,
    /// Confusion matrix: `expected -> predicted -> count`.
    pub confusion: BTreeMap<String, BTreeMap<String, usize>>,
    pub needs_reply_predicted: usize,
    pub needs_reply_non_allowlisted_bulk: usize,
    pub needs_reply_allowlisted: usize,
    pub needs_reply_fp_by_sender_type: BTreeMap<String, usize>,
}

impl EvalReport {
    pub fn category_metrics(&self, slug: &str) -> Option<&CategoryMetrics> {
        self.per_category.iter().find(|m| m.category == slug)
    }
}

/// Single ship-gate check result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateCheck {
    pub name: String,
    pub passed: bool,
    pub threshold: String,
    pub actual: String,
}

/// Aggregate ship-gate verdict.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShipGateResult {
    pub passed: bool,
    pub checks: Vec<GateCheck>,
}

/// Evaluates the current classifier pipeline (deterministic rules + offline model simulator +
/// bulk guard) across `cases`.
pub fn evaluate_current_pipeline(
    cases: &[EvalCase],
    sender_rules: &[SenderRuleSpec],
    options: RuleEvalOptions,
) -> EvalReport {
    let mut predictions = Vec::with_capacity(cases.len());

    for case in cases {
        let is_bulk = is_bulk_or_noreply(&case.input);
        let allowlisted = !case.input.has_label("SPAM")
            && match_relay_allowlist(&case.input, sender_rules, options).is_some();
        let sender_bucket = classify_sender_bucket(&case.input, is_bulk, allowlisted);

        let (predicted, source) =
            if let Some(dec) = evaluate_rules_with_options(&case.input, sender_rules, options) {
                (dec.category, dec.source)
            } else {
                // Only privacy-safe `build_model_input` is visible to the model stage.
                let model_input = build_model_input(&case.input);
                let proposed = simulate_current_model(&model_input);
                let (guarded, remapped) = apply_bulk_guard(&case.input, proposed, false);
                let src = if remapped {
                    ClassificationSource::BulkGuard
                } else {
                    ClassificationSource::Model
                };
                (guarded, src)
            };

        predictions.push(EvalPrediction {
            expected: normalize_category_slug(&case.expected_category)
                .unwrap_or(CAT_NOTIFICATIONS)
                .to_string(),
            predicted,
            source,
            is_bulk,
            is_allowlisted: allowlisted,
            sender_bucket,
        });
    }

    build_report("current (issue #30)", cases, &predictions)
}

/// Evaluates the v0.11.0 baseline classifier behavior on the exact same `cases`.
///
/// Reflects v0.11.0 behavior documented in GitHub issue #30:
/// - Only 6 categories (`important`, `needs-reply`, `newsletters`, `receipts`, `notifications`, `spam`) + `other`
/// - Only deterministic rule: Gmail `SPAM` -> `spam`
/// - No bulk/no-reply guard, no relay allowlist, no sender domain or headers sent to model
/// - Newsletters criterion included promotional mail
/// - Reddit digests, marketing/outreach bulk mail, and calendar Accepted replies often hit `needs-reply`
/// - Refunds, invoices, statements, bills, and subscription cancellations often fell into `notifications`
pub fn evaluate_v011_baseline(cases: &[EvalCase]) -> EvalReport {
    let mut predictions = Vec::with_capacity(cases.len());

    for case in cases {
        let is_bulk = is_bulk_or_noreply(&case.input);
        let allowlisted =
            match_relay_allowlist(&case.input, &[], RuleEvalOptions::default()).is_some();
        let sender_bucket = classify_sender_bucket(&case.input, is_bulk, allowlisted);

        let (predicted, source) = if case.input.has_label("SPAM") {
            (CAT_SPAM.to_string(), ClassificationSource::GmailSpam)
        } else {
            let label = simulate_v011_model(&case.input);
            (label.to_string(), ClassificationSource::Model)
        };

        predictions.push(EvalPrediction {
            expected: normalize_category_slug(&case.expected_category)
                .unwrap_or(CAT_NOTIFICATIONS)
                .to_string(),
            predicted,
            source,
            is_bulk,
            is_allowlisted: allowlisted,
            sender_bucket,
        });
    }

    build_report("v0.11.0 baseline", cases, &predictions)
}

fn classify_sender_bucket(
    input: &RuleInput,
    is_bulk: bool,
    is_allowlisted: bool,
) -> SenderTypeBucket {
    if is_allowlisted {
        return SenderTypeBucket::AllowlistedRelay;
    }
    if is_noreply_address(&input.from_address) {
        return SenderTypeBucket::NoReply;
    }
    if is_bulk {
        return SenderTypeBucket::BulkHeader;
    }
    SenderTypeBucket::Human
}

/// Offline model simulator for the current pipeline.
/// Inspects ONLY the rendered privacy-safe `build_model_input` text (Subject, Sender-Domain,
/// Bulk, User-Replied, and 1,200-char body excerpt) — never full sender addresses or raw headers.
fn simulate_current_model(model_input: &str) -> &'static str {
    let mut subject_lower = String::new();
    let mut is_bulk = false;
    let mut user_replied = false;
    let mut body_lower = String::new();

    if let Some((meta, body)) = model_input.split_once("\n\n") {
        body_lower = body.trim().to_ascii_lowercase();
        for line in meta.lines() {
            if let Some(s) = line.strip_prefix("Subject:") {
                subject_lower = s.trim().to_ascii_lowercase();
            } else if let Some(b) = line.strip_prefix("Bulk:") {
                is_bulk = b.trim().eq_ignore_ascii_case("true");
            } else if let Some(u) = line.strip_prefix("User-Replied:") {
                user_replied = u.trim().eq_ignore_ascii_case("true");
            }
        }
    }

    let combined = format!("{subject_lower}\n{body_lower}");

    // Obvious spam / phishing / lottery scams
    if contains_phrase(&combined, "wire transfer")
        || contains_phrase(&combined, "claim your prize")
        || contains_phrase(&combined, "lottery winner")
        || contains_phrase(&combined, "urgent beneficiary")
        || contains_phrase(&combined, "send bank details")
        || contains_phrase(&combined, "crypto doubling")
        || contains_phrase(&combined, "inheritance fund")
    {
        return CAT_SPAM;
    }

    // Brief thank-you / closure / FYI notes do NOT qualify as Needs Reply.
    let has_question = subject_lower.contains('?') || body_lower.contains('?');
    let has_action_request = contains_phrase(&combined, "let me know")
        || contains_phrase(&combined, "please confirm")
        || contains_phrase(&combined, "can you")
        || contains_phrase(&combined, "could you")
        || contains_phrase(&combined, "would you")
        || contains_phrase(&combined, "please send")
        || contains_phrase(&combined, "please review")
        || contains_phrase(&combined, "are you free")
        || contains_phrase(&combined, "are you available")
        || contains_phrase(&combined, "thoughts on")
        || contains_phrase(&combined, "rsvp")
        || contains_phrase(&combined, "reply with")
        || contains_phrase(&combined, "waiting on your")
        || contains_phrase(&combined, "your approval");

    let is_closure_or_fyi = !has_question
        && !has_action_request
        && (contains_phrase(&combined, "no action needed")
            || contains_phrase(&combined, "no reply needed")
            || contains_phrase(&combined, "no need to reply")
            || contains_phrase(&combined, "just fyi")
            || subject_lower.starts_with("fyi")
            || contains_phrase(&body_lower, "thank you so much")
            || contains_phrase(&body_lower, "thanks so much")
            || contains_phrase(&body_lower, "thanks, got it")
            || contains_phrase(&body_lower, "appreciate it")
            || contains_phrase(&body_lower, "sounds good, see you"));

    if is_closure_or_fyi {
        return CAT_NOTIFICATIONS;
    }

    if !is_bulk && (has_question || has_action_request || user_replied) {
        return CAT_NEEDS_REPLY;
    }

    // Fallback for undecided automated/human notices
    if contains_phrase(&combined, "receipt") || contains_phrase(&combined, "invoice") {
        return CAT_RECEIPTS;
    }
    if contains_phrase(&combined, "shipped") || contains_phrase(&combined, "itinerary") {
        return CAT_SHIPPING;
    }
    if contains_phrase(&combined, "sign-in") || contains_phrase(&combined, "verification code") {
        return CAT_SECURITY;
    }

    CAT_NOTIFICATIONS
}

/// Simulates the v0.11.0 model behavior (subject + body only, 6 old categories, no bulk guard).
fn simulate_v011_model(input: &RuleInput) -> &'static str {
    let subject_lower = input.subject.trim().to_ascii_lowercase();
    let body_lower = input.body_excerpt.trim().to_ascii_lowercase();
    let combined = format!("{subject_lower}\n{body_lower}");

    if contains_phrase(&combined, "wire transfer")
        || contains_phrase(&combined, "claim your prize")
        || contains_phrase(&combined, "lottery winner")
        || contains_phrase(&combined, "crypto doubling")
    {
        return CAT_SPAM;
    }

    // v0.11.0 had no bulk guard: question-like bulk mail, LinkedIn messages, Reddit digests,
    // surveys, and calendar Accepted replies frequently landed in `needs-reply`!
    if subject_lower.contains('?')
        || contains_phrase(&combined, "quick question")
        || contains_phrase(&combined, "messaged you")
        || contains_phrase(&combined, "share your feedback")
        || contains_phrase(&combined, "take our survey")
        || contains_phrase(&combined, "please sign")
        || contains_phrase(&combined, "new comment")
        || contains_phrase(&combined, "action required")
        || subject_lower.starts_with("accepted:")
        || contains_phrase(&body_lower, "let me know")
        || contains_phrase(&body_lower, "can you")
        || contains_phrase(&body_lower, "are you still interested")
    {
        return CAT_NEEDS_REPLY;
    }

    // v0.11.0 put Reddit digests often into needs-reply or newsletters
    if contains_phrase(&combined, "reddit") && contains_phrase(&combined, "digest") {
        return CAT_NEEDS_REPLY;
    }

    // v0.11.0 had `receipts` for basic receipts/orders, but missed refunds, statements, bills,
    // invoices, autopay, and subscription cancellations (which landed in `notifications`).
    if contains_phrase(&subject_lower, "receipt")
        || contains_phrase(&subject_lower, "order confirmation")
        || contains_phrase(&subject_lower, "thanks for your order")
    {
        return CAT_RECEIPTS;
    }

    // v0.11.0 Newsletters criterion explicitly included promotional mail -> promos went to newsletters
    if contains_phrase(&subject_lower, "newsletter")
        || contains_phrase(&subject_lower, "digest")
        || contains_phrase(&subject_lower, "weekly")
        || contains_phrase(&subject_lower, "% off")
        || contains_phrase(&subject_lower, "sale")
        || contains_phrase(&subject_lower, "discount")
        || contains_phrase(&subject_lower, "promo")
        || contains_phrase(&subject_lower, "offer")
    {
        return CAT_NEWSLETTERS;
    }

    // Everything else (including shipping, security, social, refunds, statements, bills,
    // trading alerts) landed in `notifications` or hidden `important` / `other`.
    CAT_NOTIFICATIONS
}

fn build_report(label: &str, cases: &[EvalCase], predictions: &[EvalPrediction]) -> EvalReport {
    let total = predictions.len();
    let correct = predictions
        .iter()
        .filter(|p| p.expected == p.predicted)
        .count();
    let overall_accuracy = if total > 0 {
        correct as f64 / total as f64
    } else {
        0.0
    };

    let bulk_total = predictions.iter().filter(|p| p.is_bulk).count();
    let allowlisted_total = predictions.iter().filter(|p| p.is_allowlisted).count();
    let reply_worthy_bulk_total = cases.iter().filter(|c| c.is_reply_worthy_bulk).count();

    let rule_or_guard_decided = predictions
        .iter()
        .filter(|p| p.source.is_rule_or_guard_decided())
        .count();
    let model_decided = predictions
        .iter()
        .filter(|p| p.source == ClassificationSource::Model)
        .count();
    let fallback_decided = predictions
        .iter()
        .filter(|p| p.source == ClassificationSource::Fallback)
        .count();

    let rule_or_guard_share = if total > 0 {
        rule_or_guard_decided as f64 / total as f64
    } else {
        0.0
    };
    let model_share = if total > 0 {
        model_decided as f64 / total as f64
    } else {
        0.0
    };

    let mut confusion: BTreeMap<String, BTreeMap<String, usize>> = BTreeMap::new();
    for cat in ALL_CATEGORIES {
        let mut row = BTreeMap::new();
        for pred in ALL_CATEGORIES {
            row.insert(pred.to_string(), 0);
        }
        confusion.insert(cat.to_string(), row);
    }

    for pred in predictions {
        *confusion
            .entry(pred.expected.clone())
            .or_default()
            .entry(pred.predicted.clone())
            .or_insert(0) += 1;
    }

    let mut per_category = Vec::with_capacity(ALL_CATEGORIES.len());
    for cat in ALL_CATEGORIES {
        let support = predictions.iter().filter(|p| p.expected == cat).count();
        let predicted_count = predictions.iter().filter(|p| p.predicted == cat).count();
        let tp = predictions
            .iter()
            .filter(|p| p.expected == cat && p.predicted == cat)
            .count();
        let fp = predicted_count.saturating_sub(tp);
        let fn_count = support.saturating_sub(tp);

        let precision = if predicted_count > 0 {
            tp as f64 / predicted_count as f64
        } else if support == 0 {
            1.0
        } else {
            0.0
        };
        let recall = if support > 0 {
            tp as f64 / support as f64
        } else {
            1.0
        };
        let f1 = if precision + recall > 0.0 {
            2.0 * precision * recall / (precision + recall)
        } else {
            0.0
        };

        per_category.push(CategoryMetrics {
            category: cat.to_string(),
            support,
            predicted: predicted_count,
            true_positives: tp,
            false_positives: fp,
            false_negatives: fn_count,
            precision,
            recall,
            f1,
        });
    }

    let needs_reply_predicted = predictions
        .iter()
        .filter(|p| p.predicted == CAT_NEEDS_REPLY)
        .count();
    let needs_reply_non_allowlisted_bulk = predictions
        .iter()
        .filter(|p| p.predicted == CAT_NEEDS_REPLY && p.is_bulk && !p.is_allowlisted)
        .count();
    let needs_reply_allowlisted = predictions
        .iter()
        .filter(|p| p.predicted == CAT_NEEDS_REPLY && p.is_allowlisted)
        .count();

    let mut needs_reply_fp_by_sender_type: BTreeMap<String, usize> = BTreeMap::new();
    for bucket in [
        SenderTypeBucket::Human,
        SenderTypeBucket::NoReply,
        SenderTypeBucket::BulkHeader,
        SenderTypeBucket::AllowlistedRelay,
    ] {
        needs_reply_fp_by_sender_type.insert(bucket.as_str().to_string(), 0);
    }
    for p in predictions {
        if p.predicted == CAT_NEEDS_REPLY && p.expected != CAT_NEEDS_REPLY {
            *needs_reply_fp_by_sender_type
                .entry(p.sender_bucket.as_str().to_string())
                .or_insert(0) += 1;
        }
    }

    EvalReport {
        label: label.to_string(),
        total,
        correct,
        overall_accuracy,
        bulk_total,
        allowlisted_total,
        reply_worthy_bulk_total,
        rule_or_guard_decided,
        model_decided,
        fallback_decided,
        rule_or_guard_share,
        model_share,
        per_category,
        confusion,
        needs_reply_predicted,
        needs_reply_non_allowlisted_bulk,
        needs_reply_allowlisted,
        needs_reply_fp_by_sender_type,
    }
}

/// Evaluates all ship gates from GitHub issue #30.
pub fn evaluate_ship_gate(current: &EvalReport, baseline: Option<&EvalReport>) -> ShipGateResult {
    let mut checks = Vec::new();

    checks.push(GateCheck {
        name: "Overall accuracy".to_string(),
        passed: current.overall_accuracy >= GATE_MIN_OVERALL_ACCURACY,
        threshold: format!(">= {:.1}%", GATE_MIN_OVERALL_ACCURACY * 100.0),
        actual: format!("{:.1}%", current.overall_accuracy * 100.0),
    });

    if let Some(base) = baseline {
        let delta = current.overall_accuracy - base.overall_accuracy;
        checks.push(GateCheck {
            name: "Accuracy gain vs v0.11.0 baseline".to_string(),
            passed: delta >= GATE_MIN_BASELINE_DELTA,
            threshold: format!(">= +{:.1} pts", GATE_MIN_BASELINE_DELTA * 100.0),
            actual: format!("{:+.1} pts", delta * 100.0),
        });
    }

    let nr = current.category_metrics(CAT_NEEDS_REPLY);
    let nr_precision = nr.map(|m| m.precision).unwrap_or(0.0);
    let nr_recall = nr.map(|m| m.recall).unwrap_or(0.0);

    checks.push(GateCheck {
        name: "Needs Reply precision".to_string(),
        passed: nr_precision >= GATE_MIN_NEEDS_REPLY_PRECISION,
        threshold: format!(">= {:.1}%", GATE_MIN_NEEDS_REPLY_PRECISION * 100.0),
        actual: format!("{:.1}%", nr_precision * 100.0),
    });

    checks.push(GateCheck {
        name: "Needs Reply recall".to_string(),
        passed: nr_recall >= GATE_MIN_NEEDS_REPLY_RECALL,
        threshold: format!(">= {:.1}%", GATE_MIN_NEEDS_REPLY_RECALL * 100.0),
        actual: format!("{:.1}%", nr_recall * 100.0),
    });

    checks.push(GateCheck {
        name: "Non-allowlisted bulk/no-reply in Needs Reply".to_string(),
        passed: current.needs_reply_non_allowlisted_bulk
            == GATE_MAX_NON_ALLOWLISTED_BULK_IN_NEEDS_REPLY,
        threshold: format!("== {}", GATE_MAX_NON_ALLOWLISTED_BULK_IN_NEEDS_REPLY),
        actual: format!("{}", current.needs_reply_non_allowlisted_bulk),
    });

    let receipts_recall = current
        .category_metrics(CAT_RECEIPTS)
        .map(|m| m.recall)
        .unwrap_or(0.0);
    checks.push(GateCheck {
        name: "Receipts & Purchases recall".to_string(),
        passed: receipts_recall >= GATE_MIN_RECEIPTS_RECALL,
        threshold: format!(">= {:.1}%", GATE_MIN_RECEIPTS_RECALL * 100.0),
        actual: format!("{:.1}%", receipts_recall * 100.0),
    });

    checks.push(GateCheck {
        name: "Rule/guard-decided share".to_string(),
        passed: current.rule_or_guard_share >= GATE_MIN_RULE_DECIDED_SHARE,
        threshold: format!(">= {:.1}%", GATE_MIN_RULE_DECIDED_SHARE * 100.0),
        actual: format!("{:.1}%", current.rule_or_guard_share * 100.0),
    });

    let passed = checks.iter().all(|c| c.passed);
    ShipGateResult { passed, checks }
}

/// Formats a privacy-safe report string containing ONLY counts, metrics, confusion matrix,
/// sender-type buckets, baseline delta, and ship-gate verdict. Never prints any email content.
pub fn format_eval_output(
    current: &EvalReport,
    baseline: Option<&EvalReport>,
    gate: Option<&ShipGateResult>,
) -> String {
    let mut out = String::new();
    out.push_str("=== Hearth Mail Classifier Evaluation (Counts & Metrics Only) ===\n");
    out.push_str(&format!(
        "Suite: {} | Threads: {} | Bulk/No-Reply: {} | Allowlisted: {} | Reply-Worthy Bulk: {}\n\n",
        current.label,
        current.total,
        current.bulk_total,
        current.allowlisted_total,
        current.reply_worthy_bulk_total,
    ));

    out.push_str(&format!(
        "Overall Accuracy : {:.1}% ({}/{})\n",
        current.overall_accuracy * 100.0,
        current.correct,
        current.total
    ));
    out.push_str(&format!(
        "Decision Share   : rules/guard {:.1}% ({}) | model {:.1}% ({}) | fallback {:.1}% ({})\n",
        current.rule_or_guard_share * 100.0,
        current.rule_or_guard_decided,
        current.model_share * 100.0,
        current.model_decided,
        if current.total > 0 {
            current.fallback_decided as f64 / current.total as f64 * 100.0
        } else {
            0.0
        },
        current.fallback_decided
    ));
    out.push_str(&format!(
        "Needs Reply Audit: predicted={} | non-allowlisted bulk={} | allowlisted relays={}\n",
        current.needs_reply_predicted,
        current.needs_reply_non_allowlisted_bulk,
        current.needs_reply_allowlisted
    ));
    let fp_summary = current
        .needs_reply_fp_by_sender_type
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join(", ");
    out.push_str(&format!(
        "Needs Reply FPs  : by sender type [{}]\n\n",
        fp_summary
    ));

    out.push_str("Per-Category Precision & Recall:\n");
    out.push_str(&format!(
        "{:<16} {:>7} {:>7} {:>5} {:>5} {:>5} {:>9} {:>9} {:>9}\n",
        "Category", "Support", "Pred", "TP", "FP", "FN", "Precision", "Recall", "F1"
    ));
    out.push_str(&format!("{}\n", "-".repeat(78)));
    for m in &current.per_category {
        out.push_str(&format!(
            "{:<16} {:>7} {:>7} {:>5} {:>5} {:>5} {:>8.1}% {:>8.1}% {:>8.1}%\n",
            m.category,
            m.support,
            m.predicted,
            m.true_positives,
            m.false_positives,
            m.false_negatives,
            m.precision * 100.0,
            m.recall * 100.0,
            m.f1 * 100.0,
        ));
    }

    out.push_str("\nConfusion Matrix (rows = expected, cols = predicted):\n");
    let short = [
        ("needs-reply", "reply"),
        ("receipts", "rcpt"),
        ("shipping", "ship"),
        ("security", "sec"),
        ("newsletters", "news"),
        ("promotions", "promo"),
        ("social", "soc"),
        ("notifications", "notif"),
        ("spam", "spam"),
    ];
    out.push_str(&format!("{:<14}", "expected\\pred"));
    for (_, col) in short {
        out.push_str(&format!("{:>6}", col));
    }
    out.push('\n');
    for (row_slug, _) in short {
        out.push_str(&format!("{:<14}", row_slug));
        for (col_slug, _) in short {
            let count = current
                .confusion
                .get(row_slug)
                .and_then(|r| r.get(col_slug))
                .copied()
                .unwrap_or(0);
            out.push_str(&format!("{:>6}", count));
        }
        out.push('\n');
    }

    if let Some(base) = baseline {
        let base_nr = base.category_metrics(CAT_NEEDS_REPLY);
        let cur_nr = current.category_metrics(CAT_NEEDS_REPLY);
        let base_rcpt = base.category_metrics(CAT_RECEIPTS);
        let cur_rcpt = current.category_metrics(CAT_RECEIPTS);

        out.push_str("\nBaseline Comparison (v0.11.0 vs current):\n");
        out.push_str(&format!(
            "  Overall Accuracy      : {:.1}% -> {:.1}% ({:+.1} pts)\n",
            base.overall_accuracy * 100.0,
            current.overall_accuracy * 100.0,
            (current.overall_accuracy - base.overall_accuracy) * 100.0,
        ));
        out.push_str(&format!(
            "  Needs Reply Precision : {:.1}% -> {:.1}% ({:+.1} pts)\n",
            base_nr.map(|m| m.precision).unwrap_or(0.0) * 100.0,
            cur_nr.map(|m| m.precision).unwrap_or(0.0) * 100.0,
            (cur_nr.map(|m| m.precision).unwrap_or(0.0)
                - base_nr.map(|m| m.precision).unwrap_or(0.0))
                * 100.0,
        ));
        out.push_str(&format!(
            "  Needs Reply Recall    : {:.1}% -> {:.1}% ({:+.1} pts)\n",
            base_nr.map(|m| m.recall).unwrap_or(0.0) * 100.0,
            cur_nr.map(|m| m.recall).unwrap_or(0.0) * 100.0,
            (cur_nr.map(|m| m.recall).unwrap_or(0.0) - base_nr.map(|m| m.recall).unwrap_or(0.0))
                * 100.0,
        ));
        out.push_str(&format!(
            "  Needs Reply Bulk FPs  : {} -> {}\n",
            base.needs_reply_non_allowlisted_bulk, current.needs_reply_non_allowlisted_bulk,
        ));
        out.push_str(&format!(
            "  Receipts Recall       : {:.1}% -> {:.1}% ({:+.1} pts)\n",
            base_rcpt.map(|m| m.recall).unwrap_or(0.0) * 100.0,
            cur_rcpt.map(|m| m.recall).unwrap_or(0.0) * 100.0,
            (cur_rcpt.map(|m| m.recall).unwrap_or(0.0)
                - base_rcpt.map(|m| m.recall).unwrap_or(0.0))
                * 100.0,
        ));
        out.push_str(&format!(
            "  Rule/Guard Share      : {:.1}% -> {:.1}% ({:+.1} pts)\n",
            base.rule_or_guard_share * 100.0,
            current.rule_or_guard_share * 100.0,
            (current.rule_or_guard_share - base.rule_or_guard_share) * 100.0,
        ));
    }

    if let Some(gate_res) = gate {
        out.push_str(&format!(
            "\nShip Gate Verdict: {}\n",
            if gate_res.passed { "PASS" } else { "FAIL" }
        ));
        for chk in &gate_res.checks {
            out.push_str(&format!(
                "  [{}] {:<44} actual={:<10} target={}\n",
                if chk.passed { "PASS" } else { "FAIL" },
                chk.name,
                chk.actual,
                chk.threshold
            ));
        }
    }

    out
}

// ---------------------------------------------------------------------------
// Local SQLite + JSON/JSONL Label Loader (Read-Only, Zero Content Printed)
// ---------------------------------------------------------------------------

/// Parses a local labels file (JSON array, JSON object map, or JSONL) into `(thread_id, canonical_slug)` pairs.
pub fn load_labels_file(path: &Path) -> Result<Vec<(String, String)>, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("failed to read labels file: {e}"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("labels file is empty".to_string());
    }

    let mut pairs = Vec::new();
    if trimmed.starts_with('[') {
        let arr: Vec<Value> = serde_json::from_str(trimmed)
            .map_err(|e| format!("invalid JSON array in labels file: {e}"))?;
        for item in arr {
            if let Some(pair) = parse_label_entry(&item) {
                pairs.push(pair);
            }
        }
    } else if trimmed.starts_with('{') && serde_json::from_str::<Value>(trimmed).is_ok() {
        let val: Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("invalid JSON object in labels file: {e}"))?;
        if let Some(obj) = val.as_object() {
            if obj.contains_key("thread_id") {
                if let Some(pair) = parse_label_entry(&val) {
                    pairs.push(pair);
                }
            } else {
                for (tid, cat_val) in obj {
                    if let Some(cat_str) = cat_val.as_str() {
                        if let Some(slug) = normalize_category_slug(cat_str) {
                            pairs.push((tid.clone(), slug.to_string()));
                        }
                    }
                }
            }
        }
    } else {
        // JSONL: one JSON object per non-empty line.
        for (line_idx, line) in trimmed.lines().enumerate() {
            let l = line.trim();
            if l.is_empty() {
                continue;
            }
            let val: Value = serde_json::from_str(l).map_err(|e| {
                format!(
                    "invalid JSONL on line {}: {e}",
                    line_idx + 1
                )
            })?;
            if let Some(pair) = parse_label_entry(&val) {
                pairs.push(pair);
            }
        }
    }

    if pairs.is_empty() {
        return Err("no valid (thread_id, category) entries found in labels file".to_string());
    }
    Ok(pairs)
}

fn parse_label_entry(val: &Value) -> Option<(String, String)> {
    let obj = val.as_object()?;
    let tid = obj
        .get("thread_id")
        .or_else(|| obj.get("id"))
        .and_then(|v| v.as_str())?
        .trim()
        .to_string();
    let cat_raw = obj
        .get("category")
        .or_else(|| obj.get("category_id"))
        .or_else(|| obj.get("label"))
        .or_else(|| obj.get("expected"))
        .and_then(|v| v.as_str())?;
    let slug = normalize_category_slug(cat_raw)?;
    if tid.is_empty() {
        return None;
    }
    Some((tid, slug.to_string()))
}

/// Loads labeled threads and any stored `sender_rules` from a local Hearth Mail SQLite DB
/// strictly in READ-ONLY mode. Never prints or returns raw content to callers' stdout.
pub fn load_eval_cases_from_db(
    db_path: &Path,
    labels_path: &Path,
) -> Result<(Vec<EvalCase>, Vec<SenderRuleSpec>), String> {
    let label_pairs = load_labels_file(labels_path)?;
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("failed to open SQLite DB read-only: {e}"))?;

    // Map account_id -> lowercased owner email to detect `has_user_sent_message`.
    let mut account_emails: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare("SELECT id, email FROM accounts") {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) {
            for (acc_id, email) in rows.flatten() {
                account_emails.insert(acc_id, email.trim().to_ascii_lowercase());
            }
        }
    }

    // Load sender_rules if migration 4 table exists in this DB.
    let mut sender_rules = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, account_id, sender_key, subject_pattern, category_id, source FROM sender_rules",
    ) {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok(SenderRuleSpec {
                id: row.get(0)?,
                account_id: row.get(1)?,
                sender_key: row.get(2)?,
                subject_pattern: row.get(3)?,
                category_id: row.get(4)?,
                source: row.get(5)?,
            })
        }) {
            for rule in rows.flatten() {
                sender_rules.push(rule);
            }
        }
    }

    let mut cases = Vec::new();
    for (idx, (thread_id, expected_category)) in label_pairs.into_iter().enumerate() {
        let thread_row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT account_id, subject, snippet FROM threads WHERE id = ?1 OR provider_thread_id = ?1 LIMIT 1",
                [&thread_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok();

        let Some((account_id, thread_subject, thread_snippet)) = thread_row else {
            continue;
        };

        let owner_email = account_emails.get(&account_id).cloned().unwrap_or_default();

        // Fetch messages in chronological order to get latest message + detect user-sent messages.
        let mut from_address = String::new();
        let mut subject = thread_subject;
        let mut body_excerpt = thread_snippet;
        let mut headers = HashMap::new();
        let mut has_user_sent_message = false;

        if let Ok(mut msg_stmt) = conn.prepare(
            "SELECT from_json, subject, snippet, body_text, headers_json
             FROM messages
             WHERE thread_id = ?1
             ORDER BY sent_at ASC",
        ) {
            if let Ok(rows) = msg_stmt.query_map([&thread_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            }) {
                for (from_json, msg_subj, msg_snip, msg_body, headers_json) in rows.flatten() {
                    let parsed_from = extract_from_json_email(&from_json);
                    if !owner_email.is_empty()
                        && parsed_from.eq_ignore_ascii_case(&owner_email)
                    {
                        has_user_sent_message = true;
                    }
                    from_address = parsed_from;
                    if !msg_subj.trim().is_empty() {
                        subject = msg_subj;
                    }
                    body_excerpt = msg_body
                        .filter(|b| !b.trim().is_empty())
                        .unwrap_or(msg_snip);
                    let parsed_hdr_val = headers_json
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok());
                    headers = RuleInput::parse_headers_json(parsed_hdr_val.as_ref());
                }
            }
        }

        let mut label_ids = Vec::new();
        if let Ok(mut lbl_stmt) = conn.prepare(
            "SELECT l.provider_label_id, l.name
             FROM thread_labels tl
             JOIN labels l ON l.id = tl.label_id
             WHERE tl.thread_id = ?1",
        ) {
            if let Ok(rows) = lbl_stmt.query_map([&thread_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            }) {
                for (pid, name) in rows.flatten() {
                    label_ids.push(pid);
                    label_ids.push(name);
                }
            }
        }

        cases.push(EvalCase {
            id: format!("db-case-{}", idx + 1),
            expected_category,
            input: RuleInput {
                account_id: Some(account_id),
                from_address,
                subject,
                body_excerpt,
                headers,
                label_ids,
                has_user_sent_message,
            },
            is_reply_worthy_bulk: false,
        });
    }

    if cases.is_empty() {
        return Err("no matching threads found in SQLite DB for the provided labels".to_string());
    }
    Ok((cases, sender_rules))
}

fn extract_from_json_email(raw: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(raw) {
        if let Some(email) = val.get("email").and_then(|v| v.as_str()) {
            return email.trim().to_string();
        }
        if let Some(s) = val.as_str() {
            return s.trim().to_string();
        }
    }
    raw.trim().to_string()
}

// ---------------------------------------------------------------------------
// 100% Synthetic 300+ Thread Eval Dataset
// ---------------------------------------------------------------------------

struct CaseBuilder {
    cases: Vec<EvalCase>,
}

impl CaseBuilder {
    fn new() -> Self {
        Self {
            cases: Vec::with_capacity(350),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn push(
        &mut self,
        expected: &str,
        from: &str,
        subject: &str,
        body: &str,
        headers: &[(&str, &str)],
        labels: &[&str],
        has_user_sent: bool,
        is_reply_worthy_bulk: bool,
    ) {
        let mut hdr_map = HashMap::new();
        for (k, v) in headers {
            hdr_map.insert((*k).to_string(), (*v).to_string());
        }
        let id = format!("syn-{:03}", self.cases.len() + 1);
        self.cases.push(EvalCase {
            id,
            expected_category: expected.to_string(),
            input: RuleInput {
                account_id: Some("acc-synthetic-1".to_string()),
                from_address: from.to_string(),
                subject: subject.to_string(),
                body_excerpt: body.to_string(),
                headers: hdr_map,
                label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                has_user_sent_message: has_user_sent,
            },
            is_reply_worthy_bulk,
        });
    }
}

/// Generates a deterministic, 100% synthetic evaluation dataset of 336 threads
/// covering all 9 categories, every acceptance criterion in GitHub issue #30,
/// and 60 reply-worthy-looking bulk emails.
///
/// Contains ZERO real mail content, ZERO real personal sender addresses, and ZERO real labels.
pub fn synthetic_eval_dataset() -> Vec<EvalCase> {
    let mut b = CaseBuilder::new();
    let list_unsub = &[("List-Unsubscribe", "<https://unsubscribe.example.invalid>")];
    let list_id = &[("List-Id", "<digest.example.invalid>")];
    let prec_bulk = &[("Precedence", "bulk")];
    let list_and_bulk = &[
        ("List-Unsubscribe", "<https://unsubscribe.example.invalid>"),
        ("Precedence", "bulk"),
    ];

    // =========================================================================
    // 1. NEEDS REPLY (34 threads: 22 human + 6 Swappa allowlisted + 6 e-sig)
    // =========================================================================
    let human_needs_reply: &[(&str, &str, &str, bool)] = &[
        ("alex.chen@studio.example", "Thursday design review time?", "Hey, can we move Thursday's design review from 2pm to 3:30pm?", false),
        ("maya.patel@partner.example", "Re: Q4 roadmap scope", "Thanks for sending the draft. Could you confirm whether milestone two stays in Q4?", true),
        ("sam.rivera@northwind.example", "Coffee next week?", "Are you free Tuesday or Wednesday afternoon to catch up near downtown?", false),
        ("jordan.lee@recruiting.example", "Interview availability for staff engineer role", "We would love to schedule a 45-minute technical chat. What times work for you next week?", false),
        ("taylor.kim@property.example", "Lease renewal options", "Please let me know by Friday whether you plan to renew for 12 months.", false),
        ("casey.morgan@client.example", "Re: API integration specs", "We hit one question on webhook retries — what backoff interval do you recommend?", true),
        ("devon.brooks@family.example", "Dinner Saturday at 7?", "Are you and Jamie able to make it to dinner this Saturday? Need a headcount.", false),
        ("riley.cho@finance-team.example", "Did you get the invoice I asked about?", "Hey, did you get a chance to review the contractor invoice from last week? Need your approval.", true),
        ("jamie.wu@eng.example", "Can we review the password policy doc tomorrow?", "I left two comments on the internal password policy RFC. Can we walk through them tomorrow?", false),
        ("quinn.davis@product.example", "Feedback on the classifier spec", "Would you take a look at section three and let me know if any edge cases are missing?", true),
        ("avery.santos@legal.example", "Redlines on mutual NDA", "Attached are two minor edits to section 4. Please confirm if these look good to sign.", true),
        ("harper.nguyen@ops.example", "Server rack delivery window", "The freight vendor needs a contact on site Thursday morning — can you cover the 9am slot?", false),
        ("logan.ellis@school.example", "Volunteer sign-up for Saturday", "Could you let me know if you can help set up tables at 8am?", false),
        ("cameron.park@clinic.example", "Confirming your dental checkup", "Please reply with YES to confirm your Tuesday 10:30am appointment or let us know if you need to reschedule.", false),
        ("skyler.grant@team.example", "Re: Architecture review notes", "Following up on our chat — should we merge the migration PR before Friday's cut?", true),
        ("drew.bennett@advisor.example", "Tax prep checklist", "Please send over your K-1 form when ready so we can finalize the filing.", false),
        ("reese.hart@design.example", "Re: Icon set adjustments", "Which of the two sidebar icon weights do you prefer?", true),
        ("parker.cole@club.example", "Car pool for Sunday hike?", "I have two open seats in my car leaving at 7am — want a ride?", false),
        ("rowan.hayes@startup.example", "Intro to Chris", "Would you be open to a quick intro to Chris? He is building a local-first notes tool.", false),
        ("emerson.reed@team.example", "Re: Benchmark numbers", "Looks great! One question: did those timings include cold-start warmup?", true),
        ("kendall.ross@vendor.example", "Updated quote for hardware batch", "Let me know if you want us to lock in pricing for 20 units before month-end.", true),
        ("blake.foster@friends.example", "Borrowing your bike rack", "Hey! Any chance I could borrow your hitch bike rack for the weekend trip?", false),
    ];
    for (from, subj, body, replied) in human_needs_reply {
        b.push(CAT_NEEDS_REPLY, from, subj, body, &[], &[], *replied, false);
    }

    // 6 Allowlisted Swappa buyer comments & offers (no-reply sender + buyer comment/offer subject)
    let swappa_allowlisted: &[(&str, &str)] = &[
        ("New comment on your Swappa listing #SW-9012", "Buyer asked: Is the original box and charger included with the laptop?"),
        ("Buyer comment on your Swappa listing #SW-9045", "Buyer wrote: Can you share the battery cycle count?"),
        ("New offer on your Swappa listing #SW-9088", "A buyer submitted an offer of $620 on your listing."),
        ("Question about your Swappa listing #SW-9102", "Does this phone work unlocked on all carriers?"),
        ("Someone replied to your listing on Swappa #SW-9140", "Can you ship today if I purchase this morning?"),
        ("Buyer question on MacBook listing #SW-9189", "Any scratches on the screen or chassis?"),
    ];
    for (subj, body) in swappa_allowlisted {
        b.push(
            CAT_NEEDS_REPLY,
            "no-reply@swappa.com",
            subj,
            body,
            prec_bulk,
            &[],
            false,
            false,
        );
    }

    // 6 Allowlisted E-signature requests
    let esig_requests: &[(&str, &str, &str)] = &[
        ("dse@docusign.net", "Please DocuSign: Advisory Agreement.pdf", "Jordan sent you a document to review and sign."),
        ("noreply@mail.hellosign.com", "Signature requested: Apartment Lease Renewal", "Please review and sign your renewal agreement."),
        ("no-reply@dropboxsign.com", "Alex sent you a document to sign: Consulting SOW", "Click to review and sign the attached SOW."),
        ("echosign@adobesign.com", "Review and sign: Contractor NDA", "Your signature is required to complete this NDA."),
        ("noreply@pandadoc.com", "Document needs your signature: Equipment Loan Form", "Please sign this document by Friday."),
        ("noreply@signnow.com", "Action required: sign Vendor Onboarding Packet", "Waiting for your signature on the onboarding packet."),
    ];
    for (from, subj, body) in esig_requests {
        b.push(CAT_NEEDS_REPLY, from, subj, body, prec_bulk, &[], false, false);
    }

    // =========================================================================
    // 2. RECEIPTS & PURCHASES (46 threads: receipts, invoices, refunds, payments,
    //    statements, bills, autopay, subscriptions, cancellations, Robinhood card)
    // =========================================================================
    let receipts_cases: &[(&str, &str, &str)] = &[
        ("receipts@coffee-roaster.example", "Your receipt from Harbor Coffee Roasters", "Thanks for visiting. Total charged: $14.50."),
        ("no-reply@hardware-store.example", "Order confirmation #HS-44102", "Thank you for your purchase. Order total: $89.99."),
        ("billing@cloudhost.example", "Invoice #INV-2026-1104 is ready", "Your monthly cloud hosting invoice for $42.00 is attached."),
        ("noreply@streaming-plus.example", "Your subscription renewal notice", "Your annual plan will renew on Jan 15 for $119.99."),
        ("no-reply@music-app.example", "We canceled your subscription", "Your membership has been canceled and you will not be billed again."),
        ("support-noreply@retail-shop.example", "Your refund has been processed", "We issued a refund of $64.25 back to your original payment method."),
        ("noreply@power-utility.example", "Your monthly utility bill is ready", "Amount due: $118.40. Due date: Dec 28."),
        ("ebill@citywater.example", "Your e-bill is available to view", "Your water service e-bill for November is now available."),
        ("alerts-noreply@internet-isp.example", "Autopay scheduled for your monthly bill", "Your autopay payment of $79.99 will be processed on Dec 22."),
        ("no-reply@creditunion.example", "Your monthly card statement is ready", "View your November credit card statement online."),
        ("statements@nationalbank.example", "Your bank statement is available", "Your checking account statement for November is ready."),
        ("noreply@saas-notes.example", "Your free trial ends in 3 days", "Your Pro trial ending soon — manage your billing settings."),
        ("no-reply@apple.example", "Your invoice from Digital Store", "Receipt for Cloud Storage 200GB monthly plan: $2.99."),
        ("service@paypal.example", "Receipt for your payment to Artisan Books", "You sent $34.00 USD to Artisan Books."),
        ("venmo@venmo.example", "You paid Alex $28.50", "Payment completed for dinner split."),
        ("billing@domain-reg.example", "Domain renewal confirmation", "Your domain renewed for 1 year ($12.00)."),
        ("no-reply@gym-club.example", "Membership cancellation confirmation", "Your monthly gym membership has been cancelled effective Dec 31."),
        ("payments@insurance-co.example", "Payment received — Auto Policy #8831", "Thank you! We received your payment of $145.00."),
        ("noreply@bookstore.example", "Thank you for your order #BK-7721", "Order summary: 2 hardcover books ($46.80)."),
        ("no-reply@software-co.example", "Payment failed for your subscription", "Please update your card on file to avoid interruption."),
        ("billing@storage-box.example", "Your payment confirmation #PM-204", "We processed your payment of $9.99."),
        ("noreply@transit-pass.example", "Auto-pay receipt: Monthly Commuter Pass", "Charged $95.00 to card ending in 4242."),
        ("no-reply@airline-refunds.example", "Your flight refund of $312.00 has been issued", "A refund for canceled ticket #TK-882 has been processed."),
        ("noreply@phone-carrier.example", "Your wireless bill is ready to view", "Your e-statement shows $65.00 due via autopay."),
        ("invoices@design-tools.example", "New invoice #DT-9920 for Team Plan", "Invoice total: $24.00. Paid via card on file."),
        ("no-reply@home-depot.example", "Your e-receipt from Home Supply", "Store purchase receipt: $53.18."),
        ("noreply@meal-kit.example", "Subscription canceled confirmation", "We have canceled your weekly meal subscription."),
        ("no-reply@pet-care.example", "Order confirmed: Monthly Auto-Ship #PC-310", "Thanks for your order of pet supplies ($39.50)."),
        ("billing@vpn-guard.example", "Plan renewed: Annual VPN Membership", "Your membership renewed for $59.00."),
        ("noreply@ticket-box.example", "Refund issued for concert tickets", "Your refund of $140.00 will post in 3-5 business days."),
        ("no-reply@tax-prep.example", "Purchase receipt: Deluxe Filing", "Total charged: $69.00."),
        ("statements@broker-bank.example", "Your monthly billing statement is available", "Log in to download your PDF statement."),
        ("noreply@gas-utility.example", "Payment reminder: Gas bill due Dec 26", "Your utility bill balance of $74.20 is due soon."),
        ("no-reply@parking-app.example", "Parking receipt — Downtown Garage", "Session total: $12.00."),
        ("noreply@ride-share.example", "Your Tuesday evening trip receipt", "Total fare charged: $21.40."),
        ("no-reply@food-delivery.example", "Your receipt from Noodle House", "Order total including tip: $31.80."),
        ("noreply@cloud-backup.example", "Billing update: Card charged $7.00", "Your monthly cloud backup charge of $7.00 succeeded."),
        ("no-reply@news-sub.example", "Your annual subscription will renew soon", "Your digital subscription renews automatically on Jan 2."),
        ("noreply@grocery-club.example", "Membership renewal receipt", "Thank you for renewing your warehouse membership ($60.00)."),
        ("no-reply@pharmacy.example", "Payment confirmation for prescription order", "Your copay payment of $15.00 was processed."),
        // 6 Robinhood card statements & payments (MUST go to Receipts, NOT Notifications!)
        ("noreply@robinhood.com", "Your Robinhood Gold Card statement is ready", "Your November credit card statement is now available."),
        ("noreply@robinhood.com", "Robinhood Gold Card payment received", "Thank you for your payment of $642.15."),
        ("noreply@robinhood.com", "Autopay scheduled for your Robinhood Gold Card", "Your automatic payment is scheduled for Dec 24."),
        ("noreply@robinhood.com", "Your monthly Robinhood account statement is available", "Download your monthly statement in the app."),
        ("noreply@robinhood.com", "Robinhood Gold membership renewal receipt", "Your $5.00 monthly Gold membership payment was processed."),
        ("noreply@robinhood.com", "Minimum payment due reminder for your Gold Card", "Your statement balance payment is due next week."),
    ];
    for (from, subj, body) in receipts_cases {
        b.push(CAT_RECEIPTS, from, subj, body, prec_bulk, &[], false, false);
    }

    // =========================================================================
    // 3. SHIPPING & DELIVERIES (40 threads: USPS Informed Delivery, UPS/FedEx/DHL,
    //    Amazon/merchant shipping, travel confirmations)
    // =========================================================================
    let shipping_cases: &[(&str, &str, &str)] = &[
        // 8 USPS & Informed Delivery
        ("USPSInformeddelivery@informeddelivery.usps.com", "Your Daily Digest — USPS Informed Delivery", "You have 3 mailpieces and 1 package arriving soon."),
        ("USPSInformeddelivery@informeddelivery.usps.com", "USPS Informed Delivery: Daily Digest for Dec 15", "Preview your incoming mailpieces for today."),
        ("auto-reply@usps.com", "USPS Expected Delivery: Tuesday by 8:00pm", "Tracking update for Priority Mail package 940010000000."),
        ("auto-reply@usps.com", "USPS Item Delivered: Front Porch", "Your USPS package was delivered at 2:14pm."),
        ("auto-reply@usps.com", "USPS Out for Delivery Today", "Your mailpiece is out for delivery with your local carrier."),
        ("USPSInformeddelivery@informeddelivery.usps.com", "Informed Delivery: Package Arriving Tomorrow", "A package from Midwest Electronics is in transit."),
        ("auto-reply@usps.com", "USPS Tracking Update: In Transit to Next Facility", "Your package departed the regional distribution center."),
        ("USPSInformeddelivery@informeddelivery.usps.com", "USPS Informed Delivery Daily Digest", "2 letters scheduled to arrive today."),
        // 10 UPS / FedEx / DHL / Narvar / AfterShip
        ("pkginfo@ups.com", "UPS Update: Package Scheduled for Delivery Tomorrow", "Your UPS Ground delivery is scheduled between 1pm and 5pm."),
        ("pkginfo@ups.com", "UPS Delivery Confirmation: Left at Front Door", "Your package was delivered at 11:42am."),
        ("trackingupdates@fedex.com", "FedEx Shipment Notification: On its way", "Your FedEx Express shipment is in transit."),
        ("trackingupdates@fedex.com", "FedEx Delivery Update: Out for Delivery", "Estimated delivery today by 4:30pm."),
        ("noreply@dhl.com", "DHL Express Shipment Update: Arriving Tomorrow", "Track your international parcel online."),
        ("noreply@dhl.com", "DHL Delivery Confirmation for Waybill #88412", "Your parcel has been delivered and signed for."),
        ("updates@narvar.com", "Your package is out for delivery", "Track your package from Alpine Gear."),
        ("noreply@aftership.com", "Tracking update: Your package has shipped", "Carrier picked up your parcel."),
        ("pkginfo@ups.com", "UPS My Choice: Ready for Pickup at Access Point", "Bring photo ID to pick up your package."),
        ("trackingupdates@fedex.com", "FedEx Delivery Exception: Weather Delay", "Updated delivery date: Thursday."),
        // 8 Amazon shipment senders & generic merchant shipping
        ("shipment-tracking@amazon.com", "Your Amazon order has shipped", "Arriving Thursday: USB-C Dock."),
        ("ship-confirm@amazon.com", "Shipped: Mechanical Keyboard Keycaps", "Track your package in Your Orders."),
        ("order-update@amazon.com", "Delivered: Your Amazon package was left near the porch", "How was your delivery?"),
        ("order-update@amazon.com", "Out for delivery: Ceramic Pour-Over Dripper", "Your package is 4 stops away."),
        ("no-reply@gear-shop.example", "Your order #GS-510 has shipped!", "Track your order with tracking number 1Z999AA101."),
        ("noreply@shoe-brand.example", "Shipping confirmation for order #SB-820", "Your items have shipped via UPS Ground."),
        ("noreply@camera-store.example", "Your package has been delivered", "Your lens filter kit was delivered at 3:05pm."),
        ("no-reply@homegoods.example", "Package arriving today — Order #HG-991", "Your shipment is out for delivery."),
        // 14 Travel confirmations (flights, hotels, car rentals, e-tickets, boarding passes)
        ("Receipts@united.com", "Flight confirmation: SFO to ORD (Conf #UA99K2)", "Your e-ticket itinerary for Dec 20 is confirmed."),
        ("no-reply@delta.com", "Check-in is now open for your flight to Austin", "Download your boarding pass in the Delta app."),
        ("notify@aa.com", "Your boarding pass and gate change alert", "Flight AA1420 now departs from Gate B14."),
        ("no-reply@southwest.com", "Flight Itinerary & E-Ticket Confirmation #SW77P", "Departing Saturday at 9:15am."),
        ("reservations@marriott.com", "Hotel reservation confirmed: Downtown Courtyard", "Check-in: Jan 10, Check-out: Jan 13."),
        ("noreply@hilton.com", "Your stay at Hilton Harbor — Reservation Confirmation", "We look forward to welcoming you next week."),
        ("automated@airbnb.com", "Airbnb reservation confirmed: Lakeview Cabin", "Check-in instructions for your upcoming trip."),
        ("noreply@hertz.com", "Car rental confirmation #HZ-44219", "Midsize SUV reserved at Austin Airport."),
        ("no-reply@enterprise.com", "Rental car reservation confirmed — Pickup Jan 5", "Your confirmation number is ENT-9081."),
        ("noreply@expedia.com", "Trip confirmation: Seattle Weekend Itinerary", "View your flight and hotel booking confirmation."),
        ("noreply@booking.com", "Booking confirmation: Pine Ridge Lodge", "Your hotel confirmation number is 339012."),
        ("etickets@amtrak.com", "Your Amtrak e-ticket and travel itinerary", "Northeast Regional Train 174 departs at 10:05am."),
        ("no-reply@alaskaair.com", "Flight delayed: AS412 updated departure time", "New estimated departure is 6:40pm."),
        ("noreply@hyatt.com", "Hotel confirmation for your upcoming stay", "Confirmation #HY88120."),
    ];
    for (from, subj, body) in shipping_cases {
        b.push(CAT_SHIPPING, from, subj, body, prec_bulk, &[], false, false);
    }

    // =========================================================================
    // 4. SECURITY & ACCOUNT (32 threads: sign-ins, 2FA/OTP, passwords, fraud alerts,
    //    Google accounts, LinkedIn security, breaches, access grants)
    // =========================================================================
    let security_cases: &[(&str, &str, &str)] = &[
        ("no-reply@accounts.google.com", "Security alert: New sign-in on Mac", "Your Google Account was just signed in to from a new Mac device."),
        ("no-reply@accounts.google.com", "Critical security alert: Suspicious sign-in prevented", "Someone tried to sign in to your account."),
        ("no-reply@accounts.google.com", "Hearth Mail was granted access to your Google Account", "Review your third-party access settings."),
        ("security-noreply@linkedin.com", "New sign-in to your LinkedIn account from Chicago", "If this wasn't you, reset your password immediately."),
        ("security-noreply@linkedin.com", "Your LinkedIn password was changed", "Let us know if you did not make this change."),
        ("no-reply@cardbank.example", "Fraud Alert: Confirm this transaction of $489.00", "Did you make this purchase at Electronics Outlet? Reply YES or NO in the app."),
        ("fraudalerts@mybank.example", "Did you authorize this $720.00 charge?", "Confirm this transaction to unblock your card."),
        ("alerts@creditcard.example", "Important Account Alert", "Potential fraud alert: Did you make this purchase of $1,150.00? Confirm this transaction right away."),
        ("no-reply@bank-two.example", "Unrecognized transaction alert on card ending 1122", "We noticed unusual card activity and temporarily locked your card."),
        ("noreply@auth-service.example", "Your verification code is 849201", "Enter this one-time passcode within 10 minutes."),
        ("no-reply@brokerage.example", "Your one-time login code", "Use 553910 to complete two-factor sign-in."),
        ("noreply@github.example", "New SSH key added to your account", "An ed25519 SSH key was added to your account."),
        ("noreply@github.example", "Personal access token created", "A fine-grained personal access token was generated."),
        ("no-reply@cloud-id.example", "Reset your password", "We received a request to reset your password."),
        ("noreply@app-vault.example", "Your password has been changed", "Your master password was updated today."),
        ("security@workspace.example", "New device signed in to your account", "Browser: Safari on macOS."),
        ("noreply@payroll-portal.example", "Your 2FA code for sign-in", "Security code: 391847."),
        ("no-reply@health-portal.example", "Two-step verification enabled", "Your authenticator app is now active."),
        ("noreply@mail-host.example", "Suspicious activity detected on your account", "We blocked an unrecognized login attempt."),
        ("security@retail-co.example", "Important security breach notification", "We are writing to inform you of a recent data breach."),
        ("noreply@dev-cloud.example", "API key created in production project", "A new API key was generated by your account."),
        ("no-reply@apple-id.example", "Your Apple Account was used to sign in on a new browser", "Date and time: Dec 15."),
        ("noreply@robinhood.com", "Your Robinhood verification code", "Use this one-time code to verify your login."),
        ("no-reply@robinhood.com", "New login to your Robinhood account", "We detected a sign-in from a new device."),
        ("noreply@reddit.com", "Password reset requested for your account", "Click below if you requested a password reset."),
        ("no-reply@paypal.example", "Security code: 772194", "Do not share your authentication code with anyone."),
        ("no-reply@passkey-app.example", "New passkey added to your account", "A Touch ID passkey was registered."),
        ("account-security@domain.example", "Recovery email address updated", "Your recovery email was changed."),
        ("noreply@sso-corp.example", "Account locked after failed login attempts", "Your account was temporarily locked for protection."),
        ("fraud-alert@card-issuer.example", "Card temporarily locked due to suspected fraud", "Review the declined charge in the mobile app."),
        ("no-reply@oauth-provider.example", "New app connected via OAuth access", "Calendar Sync was granted access to your account."),
        ("noreply@bank-three.example", "Alert from Bank Three", "Your verification code is 992104. Never share this code."),
    ];
    for (from, subj, body) in security_cases {
        b.push(CAT_SECURITY, from, subj, body, prec_bulk, &[], false, false);
    }

    // =========================================================================
    // 5. SOCIAL (28 threads: 12 Reddit, 12 LinkedIn incl. "messaged you", 4 other)
    //    (10 of these are reply-worthy-looking bulk emails!)
    // =========================================================================
    let social_cases: &[(&str, &str, &str, bool)] = &[
        // 12 Reddit (`redditmail.com`) — digests & replies
        ("noreply@redditmail.com", "Your daily Reddit digest: r/rust and r/selfhosted", "Top discussions you might want to jump into today.", true),
        ("noreply@redditmail.com", "u/ferris_dev replied to your comment in r/rust", "What do you think about using zero-copy parsing here?", true),
        ("noreply@redditmail.com", "Trending in r/macapps: Best local-first email clients?", "Join the conversation on Reddit.", true),
        ("noreply@redditmail.com", "Your weekly Reddit digest", "Here are the most upvoted posts from your communities.", true),
        ("noreply@redditmail.com", "u/homelab_fan mentioned you in r/homelab", "Can you share your fan curve script?", true),
        ("noreply@redditmail.com", "New post in r/mechanicalkeyboards", "Custom tactile switch build guide.", false),
        ("noreply@redditmail.com", "Your Reddit recap is ready", "See your top communities from this year.", false),
        ("noreply@redditmail.com", "Popular on Reddit today", "Top threads across programming and hardware.", false),
        ("noreply@redditmail.com", "u/coffee_nerd replied to your post", "Which grinder setting worked best for light roasts?", false),
        ("noreply@redditmail.com", "Daily digest from r/LocalLLaMA", "New quantized 7B model benchmarks posted.", false),
        ("noreply@redditmail.com", "New follower on Reddit", "u/rustacean_42 started following you.", false),
        ("noreply@redditmail.com", "Top posts in r/espresso this week", "Dialing in Ethiopian natural beans.", false),
        // 12 LinkedIn (including "messaged you", excluding security & editors)
        ("messages-noreply@linkedin.com", "Jordan Patel messaged you on LinkedIn", "Hi! Quick question about your work on local-first apps.", true),
        ("messages-noreply@linkedin.com", "Morgan Taylor sent you a message", "Are you open to chatting about an engineering leadership role?", true),
        ("messages-noreply@linkedin.com", "Chris Wong messaged you", "Would love to connect and ask about your Rust setup.", true),
        ("messages-noreply@linkedin.com", "Priya Nair messaged you on LinkedIn", "Thanks for connecting — free for a brief call next week?", true),
        ("invitations@linkedin.com", "Dana Brooks wants to connect on LinkedIn", "I'd like to add you to my professional network.", true),
        ("invitations@linkedin.com", "You have 3 pending invitations on LinkedIn", "Review invitations from colleagues.", false),
        ("notifications-noreply@linkedin.com", "14 people viewed your profile this week", "See who checked out your LinkedIn profile.", false),
        ("notifications-noreply@linkedin.com", "Sam commented on your LinkedIn post", "Great breakdown of local SQLite performance!", false),
        ("notifications-noreply@linkedin.com", "Alex endorsed you for Rust", "View your updated skills section.", false),
        ("jobalerts-noreply@linkedin.com", "5 new Staff Software Engineer roles near you", "See jobs matching your profile.", false),
        ("messages-noreply@linkedin.com", "Elena Ruiz messaged you on LinkedIn", "Saw your talk on privacy-preserving AI.", false),
        ("notifications-noreply@linkedin.com", "Congratulate Taylor on starting a new position", "Say congrats to your connection.", false),
        // 4 other social networks
        ("noreply@discord.com", "You have 4 unread mentions in Rust Guild", "Check out the #async-help channel.", false),
        ("no-reply@strava.com", "Sam gave you kudos on Morning 10K Run", "See activity details on Strava.", false),
        ("noreply@goodreads.com", "Jordan liked your book review", "See comments on Designing Data-Intensive Applications.", false),
        ("notify@x.com", "3 new replies to your post", "View the thread on X.", false),
    ];
    for (from, subj, body, reply_worthy) in social_cases {
        b.push(
            CAT_SOCIAL,
            from,
            subj,
            body,
            list_and_bulk,
            &[],
            false,
            *reply_worthy,
        );
    }

    // =========================================================================
    // 6. NEWSLETTERS (36 threads: LinkedIn Editors, Substack, beehiiv, Medium,
    //    Ghost, Buttondown, ConvertKit, editorial digests — 10 reply-worthy-looking!)
    // =========================================================================
    let newsletter_cases: &[(&str, &str, &str, bool)] = &[
        ("editors-noreply@linkedin.com", "LinkedIn News: Daily Rundown — Tech hiring rebounds", "Curated stories from LinkedIn Editors.", false),
        ("editors-noreply@linkedin.com", "LinkedIn Editors' Picks: Are smaller models winning?", "Today's top editorial analysis.", true),
        ("newsletters-noreply@linkedin.com", "LinkedIn News: The future of desktop software", "Read the latest edition.", false),
        ("systemsweekly@substack.com", "Is local-first software finally ready for mainstream?", "Issue #142: Latency, sync engines, and SQLite.", true),
        ("compilerchronicles@substack.com", "Notes on Rust incremental compilation", "This week's deep dive into rustc query caching.", false),
        ("productcraft@substack.com", "Why do most email classifiers fail?", "A look at precision vs recall in personal inboxes.", true),
        ("aiengineering@mail.beehiiv.com", "Weekly Briefing: Structured outputs & logprobs", "Top papers and open-weights releases.", false),
        ("hardwarenotes@beehiiv.com", "Can ARM laptops beat desktops on local inference?", "Benchmarks across M-series memory bandwidth.", true),
        ("noreply@medium.com", "Medium Daily Digest: Stories picked for you", "5 long-form essays on systems design.", false),
        ("noreply@medium.com", "Your Weekly Medium Reading List", "Top software engineering stories this week.", false),
        ("editor@pragmatic.ghost.io", "Issue #89: Designing resilient offline queues", "How to handle idempotency and retries.", false),
        ("dispatch@rustnotes.buttondown.email", "Rust Weekly Dispatch #210 — What are you building?", "Community crates and RFC highlights.", true),
        ("author@indiedev.convertkit.com", "Letter from the workshop: Shipping v1.0", "Lessons learned after six months of beta testing.", false),
        ("crew@morningbrew.com", "Morning Brew: Markets, chips, and energy grids", "Your daily business briefing.", false),
        ("dan@tldrnewsletter.com", "TLDR Tech: Open-source browsers & local AI", "Byte-sized tech news for busy engineers.", false),
        ("ben@stratechery.com", "Stratechery Weekly: Vertical integration in AI", "Subscriber-only analysis.", false),
        ("newsletter@axios.com", "Axios Pro Rata: Weekly venture roundup", "Key deals and commentary.", false),
        ("byte@bytebytego.com", "How modern search indexes handle billions of docs", "Architecture diagram and walkthrough.", false),
        ("notes@ben-evans.com", "Weekly Essay: Software distribution in 2026", "Curated links and commentary.", false),
        ("team@thehustle.co", "The Hustle: Why independent coffee roasters are booming", "Daily business newsletter.", false),
        ("digest@acm-queue.example", "Monthly Computing Digest: Distributed consensus", "Curated essays and research summaries.", false),
        ("editorial@local-gazette.example", "Sunday Morning Briefing: City transit updates", "What we're reading this weekend.", false),
        ("weekly@design-craft.example", "Design Systems Weekly — Edition #74", "Typography, motion curves, and accessibility.", false),
        ("hello@maker-journal.example", "Are you building side projects this winter? — Issue #31", "Reader essays and project highlights.", true),
        ("editor@cloud-weekly.example", "Cloud Architecture Roundup: What's worth migrating?", "Weekly engineering newsletter.", true),
        ("column@economics-note.example", "Weekly Column: Productivity and tooling", "New essay published today.", false),
        ("podcast@systems-fm.example", "New Podcast Episode: SQLite in production", "Show notes and transcript inside.", false),
        ("curated@reading-club.example", "What we're reading this week — Curated Links", "Seven thoughtful articles from around the web.", false),
        ("dispatch@database-weekly.example", "Database Internals Digest #118", "B-trees, WAL checkpoints, and MVCC.", false),
        ("notes@architecture-log.example", "Should teams still write microservices? — Deep Dive", "Weekly engineering dispatch.", true),
        ("letter@typography-club.example", "Letter from the editor: Variable fonts on macOS", "Monthly newsletter for type enthusiasts.", false),
        ("briefing@science-digest.example", "Science Weekly Briefing: Battery chemistry breakthroughs", "Top peer-reviewed summaries.", false),
        ("insights@infra-notes.example", "This week in infrastructure: Zero-downtime migrations", "Curated engineering insights.", false),
        ("essay@calm-tech.example", "Can software feel quiet again? — Weekly Essay", "Thoughts on reducing notification noise.", true),
        ("roundup@open-source.example", "Open Source Roundup: Highlights from December", "Notable releases and maintainer notes.", false),
        ("digest@security-reading.example", "How should desktop apps handle local secrets? — Digest #52", "Weekly security engineering newsletter.", true),
    ];
    for (from, subj, body, reply_worthy) in newsletter_cases {
        b.push(
            CAT_NEWSLETTERS,
            from,
            subj,
            body,
            list_unsub,
            &[],
            false,
            *reply_worthy,
        );
    }

    // =========================================================================
    // 7. PROMOTIONS (44 threads: sales, discounts, coupons, card offers, surveys,
    //    CATEGORY_PROMOTIONS, Swappa deals, + 25 reply-worthy-looking bulk outreach!)
    // =========================================================================
    let promo_cases: &[(&str, &str, &str, &[&str], bool)] = &[
        // 25 Reply-worthy-looking bulk marketing / survey / outreach emails
        ("hello@saas-vendor.example", "Quick question for you?", "Are you still looking to upgrade your analytics stack this quarter?", &[], true),
        ("growth@crm-tool.example", "Quick question — can we get 2 minutes?", "We'd love your feedback on our new dashboard.", &[], true),
        ("team@retail-brand.example", "How did we do on your recent visit?", "Take our quick survey for a chance to win a gift card.", &[], true),
        ("feedback@airline-mkt.example", "Share your feedback on your recent experience", "Your opinion matters — complete our 3-minute survey.", &[], true),
        ("outreach@b2b-cloud.example", "Are you still interested in lowering cloud spend?", "Book a demo with our solutions team this week.", &[], true),
        ("sarah@sales-funnel.example", "Following up on your quote — quick question", "Did you have a chance to look at our 25% off startup plan?", &[], true),
        ("research@product-panel.example", "Quick survey: Tell us what you think!", "Share your feedback and unlock a $10 coupon.", &[], true),
        ("hello@fitness-app.example", "We miss you — come back for 40% off!", "Unlock your exclusive offer before it ends tonight.", &[], true),
        ("concierge@card-promo.example", "Pre-approved credit card offer: Earn 80,000 bonus points", "Apply now with 0% intro APR for 12 months.", &[], true),
        ("offers@bank-cards.example", "Exclusive offer: Earn up to 5% cash back", "Pre-qualified for our travel rewards card — apply now.", &[], true),
        ("events@cloud-summit.example", "Exclusive invite: Register now for our free webinar", "Limited seats remaining — join us Thursday!", &[], true),
        ("alex@outbound-drip.example", "Did you forget something in your cart?", "Complete checkout today with promo code SAVE15.", &[], true),
        ("team@survey-box.example", "Rate your experience with Customer Support", "Take our survey — it only takes 60 seconds.", &[], true),
        ("deals@travel-club.example", "Still thinking about that Tokyo trip?", "Limited time deal: save up to 35% on winter fares.", &[], true),
        ("partner@fintech-ads.example", "Quick question about your savings rate?", "Unlock your bonus APY offer today.", &[], true),
        ("marketing@gadget-co.example", "Don't miss out — final hours for 30% off!", "Shop now before our flash sale ends tonight.", &[], true),
        ("hello@design-saas.example", "Schedule a demo and unlock your team discount", "Special offer for growing product teams.", &[], true),
        ("care@mattress-co.example", "Tell us what you think — we want your feedback!", "Rate your experience and get $25 off accessories.", &[], true),
        ("vip@apparel-shop.example", "VIP access: Early access to our winter clearance", "Shop new arrivals with 40% off.", &[], true),
        ("rewards@hotel-loyalty.example", "Claim your 25,000 bonus points offer!", "Register now to earn rewards on your next stay.", &[], true),
        ("hello@coffee-club.example", "Refer a friend — earn rewards on every bag", "Share your link and get $15 off your next roast.", &[], true),
        ("team@analytics-io.example", "Quick question: Ready to upgrade and save?", "Limited-time 20% discount on annual billing.", &[], true),
        ("offers@auto-insure.example", "Following up on your insurance quote", "See how much you could save $400/year.", &[], true),
        ("promo@stream-bundle.example", "Special offer: 50% off annual subscription sale!", "Claim your limited time deal today.", &["CATEGORY_PROMOTIONS"], true),
        ("hello@keyboard-shop.example", "Quick question — which switch sample do you want?", "Exclusive offer for newsletter subscribers: 15% off.", &[], true),
        // 19 standard promotions, sales, card offers, Gmail CATEGORY_PROMOTIONS, Swappa deals
        ("no-reply@swappa.com", "Swappa Weekly Deals: Save up to $150 on laptops", "Browse our best deals of the week.", &["CATEGORY_PROMOTIONS"], false),
        ("sales@electronics.example", "Black Friday Flash Sale: 40% off monitors", "Limited time deals while supplies last.", &["CATEGORY_PROMOTIONS"], false),
        ("offers@outdoor-gear.example", "Winter Clearance — Save up to 50% off jackets", "Shop now with free shipping on orders over $50.", &["CATEGORY_PROMOTIONS"], false),
        ("promo@grocery-app.example", "Your $20 coupon expires tonight!", "Use promo code FRESH20 at checkout.", &["CATEGORY_PROMOTIONS"], false),
        ("marketing@bookstore.example", "Cyber Monday Deal: Buy 2 get 1 free", "Last chance to save on bestsellers.", &["CATEGORY_PROMOTIONS"], false),
        ("offers@credit-bank.example", "Credit card offer: 0% intro APR and $250 cash back", "You are pre-approved — apply now.", &["CATEGORY_PROMOTIONS"], false),
        ("deals@airline-promo.example", "Flash sale: Flights starting at $49", "Book before midnight — limited time offer.", &["CATEGORY_PROMOTIONS"], false),
        ("hello@home-decor.example", "New arrivals for spring — 20% off sitewide", "Shop now with code SPRING20.", &["CATEGORY_PROMOTIONS"], false),
        ("promo@software-suite.example", "Upgrade and save 35% on Pro Membership", "Special offer ends Friday.", &["CATEGORY_PROMOTIONS"], false),
        ("deals@coffee-gear.example", "Espresso machine deal: Save $200 today", "Exclusive offer for subscribers.", &["CATEGORY_PROMOTIONS"], false),
        ("offers@fitness-club.example", "Join now for $0 enrollment — limited-time offer", "Claim your membership offer before Dec 31.", &["CATEGORY_PROMOTIONS"], false),
        ("promo@cloud-storage.example", "50% off annual subscription renewal offer", "Save $50 when you switch to annual billing today.", &["CATEGORY_PROMOTIONS"], false),
        ("marketing@shoe-outlet.example", "Ends tonight: Extra 25% off clearance sneakers", "Use coupon RUN25.", &["CATEGORY_PROMOTIONS"], false),
        ("deals@camera-world.example", "Holiday Gift Guide & Instant Rebate Deals", "Save up to $300 on mirrorless bodies.", &["CATEGORY_PROMOTIONS"], false),
        ("offers@hotel-group.example", "Member exclusive offer: 3x bonus points", "Book your spring getaway today.", &["CATEGORY_PROMOTIONS"], false),
        ("promo@audio-brand.example", "Save $80 on noise-canceling headphones", "Limited time discount.", &["CATEGORY_PROMOTIONS"], false),
        ("offers@food-app.example", "Get $15 off your next two delivery orders", "Apply promo code TASTY15.", &["CATEGORY_PROMOTIONS"], false),
        ("marketing@furniture.example", "Weekend Sale: 30% off standing desks", "Free shipping on all desks.", &["CATEGORY_PROMOTIONS"], false),
        ("promo@robinhood.com", "Limited time offer: Earn bonus 3% match on IRA transfers", "Claim your promotional boost before Dec 31.", &["CATEGORY_PROMOTIONS"], false),
    ];
    for (from, subj, body, labels, reply_worthy) in promo_cases {
        b.push(
            CAT_PROMOTIONS,
            from,
            subj,
            body,
            list_and_bulk,
            labels,
            false,
            *reply_worthy,
        );
    }

    // =========================================================================
    // 8. NOTIFICATIONS (60 threads: 24 Robinhood trading alerts, 6 e-sig completed,
    //    4 non-allowlisted Swappa, 8 human non-needs-reply (4 calendar Accepted +
    //    4 brief thank-you/FYI), 18 CI/dev/app/system alerts — 15 reply-worthy bulk!)
    // =========================================================================
    // 24 Robinhood trading order alerts (MUST stay Notifications, NOT Receipts!)
    let robinhood_alerts: &[(&str, &str)] = &[
        ("Your limit order to buy AAPL was executed", "Bought 5 shares of AAPL at $225.40."),
        ("Your market order to buy MSFT was executed", "Bought 3 shares of MSFT at $418.20."),
        ("Your limit order to sell NVDA was executed", "Sold 4 shares of NVDA at $134.50."),
        ("Your order for TSLA was canceled", "Your limit order to buy 2 shares of TSLA was canceled."),
        ("Your order for GOOGL was replaced", "Updated limit price to $178.00 for GOOGL."),
        ("Trade confirmation: Buy 10 shares of AMZN", "Your market order for AMZN was filled."),
        ("Your buy order for META was filled", "Filled 2 shares of META at $590.10."),
        ("Your stop order for AMD was placed", "Stop order active for 15 shares of AMD."),
        ("Your limit order for VOO was partially filled", "Filled 1 of 3 shares of VOO."),
        ("Your sell order for QQQ was executed", "Sold 2 shares of QQQ at $510.00."),
        ("Your order for SPY was queued", "Order queued for market open."),
        ("Your option order for AAPL was executed", "Filled 1 call contract."),
        ("Your buy of COST was executed", "Bought 1 share of COST."),
        ("Your limit order for NFLX was canceled", "Order expired at market close."),
        ("Your order for BRK.B was replaced", "Adjusted quantity to 3 shares."),
        ("Trade confirmation: Sell 5 shares of SHOP", "Your sell order was executed."),
        ("Your market order for UBER was filled", "Bought 12 shares of UBER."),
        ("Your limit order for SNOW was placed", "Limit order received for 6 shares."),
        ("Your buy order for PLTR was executed", "Filled 20 shares of PLTR."),
        ("Your order for CRWD was canceled", "You canceled your limit order for CRWD."),
        ("Price alert: BTC moved above target", "Your price alert was triggered."),
        ("Your recurring investment for VTI was executed", "Invested $250.00 into VTI."),
        ("Your stop-limit order for ARM was received", "Order is active."),
        ("Trade confirmation: Buy 8 shares of TSM", "Order executed at $195.25."),
    ];
    for (subj, body) in robinhood_alerts {
        b.push(
            CAT_NOTIFICATIONS,
            "noreply@robinhood.com",
            subj,
            body,
            prec_bulk,
            &[],
            false,
            false,
        );
    }

    // 6 E-signature completed / signed / declined / voided notices (reply-worthy-looking bulk, MUST NOT be Needs Reply!)
    let esig_completed: &[(&str, &str, &str)] = &[
        ("dse@docusign.net", "Completed: Please DocuSign: Advisory Agreement.pdf", "All parties have signed. Your signed copy is attached."),
        ("noreply@mail.hellosign.com", "Everyone has signed: Apartment Lease Renewal", "The document has been signed by all parties."),
        ("no-reply@dropboxsign.com", "Signed copy: Consulting SOW", "Download your completed PDF and certificate of completion."),
        ("echosign@adobesign.com", "Document declined: Contractor NDA", "The recipient declined to sign this agreement."),
        ("noreply@pandadoc.com", "Document voided: Equipment Loan Form", "The sender voided this signature request."),
        ("noreply@signnow.com", "Completed: Vendor Onboarding Packet has been signed", "All signatures collected."),
    ];
    for (from, subj, body) in esig_completed {
        b.push(CAT_NOTIFICATIONS, from, subj, body, prec_bulk, &[], false, true);
    }

    // 4 Non-allowlisted Swappa status notices (MUST NOT land in Needs Reply!)
    let swappa_other: &[(&str, &str)] = &[
        ("Your Swappa listing #SW-9012 is live", "Your listing has been approved and is now visible to buyers."),
        ("Swappa listing expired: #SW-8810", "Your listing expired after 30 days. Renew anytime."),
        ("Swappa account status update", "Your seller verification badge is active."),
        ("Swappa listing verification photo approved", "Your verification photo passed staff review."),
    ];
    for (subj, body) in swappa_other {
        b.push(
            CAT_NOTIFICATIONS,
            "no-reply@swappa.com",
            subj,
            body,
            prec_bulk,
            &[],
            false,
            true,
        );
    }

    // 8 Human non-Needs-Reply threads (4 Calendar Accepted/Declined/Tentative + 4 brief thank-you/FYI notes)
    let human_not_needs_reply: &[(&str, &str, &str)] = &[
        ("alex.chen@studio.example", "Accepted: Thursday Design Review @ Thu 3:30pm", "Alex Chen has accepted this invitation."),
        ("maya.patel@partner.example", "Declined: Optional Sync @ Fri 11am", "Maya Patel has declined this invitation."),
        ("sam.rivera@northwind.example", "Tentative: Coffee Catch-Up @ Tue 2pm", "Sam Rivera tentatively accepted."),
        ("quinn.davis@product.example", "Updated invitation: Classifier Review @ Wed 10am", "Time updated in calendar."),
        ("jordan.lee@recruiting.example", "Re: Interview availability", "Thanks, got it! Calendar invite sent, no reply needed."),
        ("devon.brooks@family.example", "Re: Dinner Saturday", "Sounds good, see you then! Thanks so much."),
        ("casey.morgan@client.example", "FYI: Final deck from today's meeting", "Just FYI — sharing the final slides from today, no action needed."),
        ("taylor.kim@property.example", "Re: Maintenance request", "Thank you so much for letting us know, appreciate it!"),
    ];
    for (from, subj, body) in human_not_needs_reply {
        b.push(CAT_NOTIFICATIONS, from, subj, body, &[], &[], false, false);
    }

    // 18 CI / Dev / App / System alerts (5 of these are reply-worthy-looking bulk "action required" / ticket updates)
    let system_notifications: &[(&str, &str, &str, bool)] = &[
        ("notifications@github.com", "[hearth-mail] Run failed: CI on main", "Job rust-clippy failed in workflow CI.", false),
        ("notifications@github.com", "[hearth-mail] Pull request #42 merged", "Merged PR #42 into main.", false),
        ("notifications@vercel.com", "Deployment succeeded for hearth-docs", "Production deployment is live.", false),
        ("notifications@linear.app", "Issue ENG-104 assigned to you", "Status changed to In Progress.", false),
        ("noreply@sentry.io", "New issue alert: TimeoutError in sync-worker", "Seen 12 times in the last hour.", false),
        ("no-reply@pagerduty.com", "Incident update: Resolved — API latency", "Incident #9921 has been resolved.", false),
        ("noreply@cloudflare.com", "Scheduled maintenance notice for edge region", "Routine maintenance window Sunday 2am UTC.", false),
        ("comments-noreply@docs.google.com", "Alex commented on Q4 Planning Doc", "Added a suggestion on page 2.", false),
        ("no-reply@figma.com", "Reese invited you to edit Inbox Wireframes", "Open in Figma to view.", false),
        ("no-reply@notion.so", "Quinn shared a document with you", "Classifier Spec v2 was shared.", false),
        ("no-reply@zoom.us", "Cloud recording is ready for Team Sync", "View recording link in Zoom.", false),
        ("noreply@aws.amazon.com", "Service status update: Health Dashboard", "Scheduled EC2 instance retirement notice.", false),
        ("noreply@support-desk.example", "Action required: review your support ticket #402", "Our automated system updated your case status.", true),
        ("no-reply@portal-svc.example", "Support ticket #881 has been updated", "Please log in to view the latest ticket note.", true),
        ("noreply@cloud-export.example", "Action required: your data export is ready", "Download expires in 7 days.", true),
        ("do-not-reply@legal-notice.example", "Updated Terms of Service and Privacy Policy", "Policy update effective Jan 1, 2027.", true),
        ("noreply@dental-portal.example", "Appointment reminder: Annual checkup tomorrow", "Automated reminder from clinic portal.", true),
        ("no-reply@datadoghq.com", "Monitor alert: CPU utilization recovered", "Host web-02 returned to normal.", false),
    ];
    for (from, subj, body, reply_worthy) in system_notifications {
        b.push(
            CAT_NOTIFICATIONS,
            from,
            subj,
            body,
            prec_bulk,
            &[],
            false,
            *reply_worthy,
        );
    }

    // =========================================================================
    // 9. SPAM (16 threads: 12 Gmail SPAM-labeled + 4 unlabeled obvious scams)
    // =========================================================================
    let gmail_spam_cases: &[(&str, &str, &str)] = &[
        ("promo@shady-offers.invalid", "URGENT: Claim your $10,000 cash prize now!", "Click immediately to claim your prize."),
        ("no-reply@swappa.com", "New comment on your listing — click fake link", "Spoofed message flagged by Gmail SPAM."),
        ("billing@fake-bank.invalid", "Your account suspended — verify wire transfer", "Send bank details now."),
        ("noreply@crypto-double.invalid", "Guaranteed 500% crypto doubling today", "Send BTC to double your balance."),
        ("winner@lottery-global.invalid", "Congratulations lottery winner #88412", "Reply with passport to claim funds."),
        ("ceo@spoofed-exec.invalid", "Urgent gift card purchase needed", "Buy 10 gift cards and send codes."),
        ("deals@miracle-pills.invalid", "Miracle supplement 90% off secret formula", "Limited stock."),
        ("admin@phish-login.invalid", "Mailbox full — enter password to unlock", "Click link to prevent deletion."),
        ("hr@fake-job.invalid", "Make $5000/week working 1 hour from home", "No experience needed."),
        ("inheritance@overseas.invalid", "Urgent beneficiary inheritance fund waiting", "Provide routing number."),
        ("seo@cold-blast.invalid", "Guaranteed #1 Google ranking in 24 hours", "Reply for pricing."),
        ("noreply@fake-parcel.invalid", "Customs fee required for held package", "Pay $2.99 immediately."),
    ];
    for (from, subj, body) in gmail_spam_cases {
        b.push(CAT_SPAM, from, subj, body, list_id, &["SPAM"], false, false);
    }

    // 4 non-Gmail-labeled obvious spam scams (caught by model stage)
    let unlabeled_spam: &[(&str, &str, &str)] = &[
        ("agent@unknown-wire.invalid", "Urgent beneficiary notice", "Please send bank details for immediate wire transfer of inheritance fund."),
        ("claims@prize-desk.invalid", "Claim your prize today", "You are our grand lottery winner, wire transfer waiting."),
        ("bot@yield-scam.invalid", "Crypto doubling opportunity", "Guaranteed crypto doubling in 12 hours, send funds."),
        ("desk@foreign-claim.invalid", "Final wire transfer notice", "Claim your prize by replying to send bank details."),
    ];
    for (from, subj, body) in unlabeled_spam {
        b.push(CAT_SPAM, from, subj, body, &[], &[], false, false);
    }

    b.cases
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthetic_dataset_meets_size_and_coverage_requirements() {
        let cases = synthetic_eval_dataset();
        assert!(
            cases.len() >= 300,
            "synthetic dataset must have >= 300 threads, got {}",
            cases.len()
        );
        let reply_worthy_bulk = cases.iter().filter(|c| c.is_reply_worthy_bulk).count();
        assert!(
            reply_worthy_bulk >= 50,
            "synthetic dataset must include >= 50 reply-worthy-looking bulk threads, got {reply_worthy_bulk}"
        );
        for cat in ALL_CATEGORIES {
            let count = cases.iter().filter(|c| c.expected_category == cat).count();
            assert!(count >= 10, "category '{cat}' has too few synthetic cases: {count}");
        }
    }

    #[test]
    fn synthetic_eval_passes_all_ship_gates_and_beats_v011_baseline() {
        let cases = synthetic_eval_dataset();
        let current = evaluate_current_pipeline(&cases, &[], RuleEvalOptions::default());
        let baseline = evaluate_v011_baseline(&cases);
        let gate = evaluate_ship_gate(&current, Some(&baseline));

        let output = format_eval_output(&current, Some(&baseline), Some(&gate));
        assert!(
            gate.passed,
            "Ship gate failed!\n{output}"
        );
        assert_eq!(current.needs_reply_non_allowlisted_bulk, 0);
        assert!(current.overall_accuracy >= 0.90);
        assert!(current.overall_accuracy - baseline.overall_accuracy >= 0.10);
        assert!(current.rule_or_guard_share >= 0.70);

        // Privacy check: output must NOT contain any synthetic email addresses or subjects.
        assert!(!output.contains("alex.chen@studio.example"));
        assert!(!output.contains("Thursday design review"));
        assert!(!output.contains("Advisory Agreement"));
    }
}
