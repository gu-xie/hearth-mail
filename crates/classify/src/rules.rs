//! Deterministic pre-model rule engine, Gmail category inheritance, Updates sub-label
//! splitting, cross-category Needs Reply detection, relay allowlist, bulk guard, and
//! privacy-safe model input formatter.
//!
//! Two classification modes (GitHub issue #112):
//! 1. **Gmail categories-on mode (`ClassificationMode::GmailCategories`)**:
//!    - Top-level tab comes directly from the thread's stored Gmail `CATEGORY_*` label
//!      (latest message wins; fallback to `primary` if none). ZERO classifier rules and
//!      ZERO classifier model calls run for top-level tabs.
//!    - Inside `updates` ONLY: local rules + optional model restricted strictly to the 4
//!      Updates sub-labels (`receipts`, `shipping`, `security`, `notifications`).
//!    - Cross-category `needs_reply` flag runs deterministically on EVERY inbox thread in
//!      EVERY tab (with relay allowlist and bulk guard, ZERO model calls).
//! 2. **Fallback mode (`ClassificationMode::LocalFallback`)**:
//!    - Non-Gmail IMAP or Gmail with categories off.
//!    - Local rules (+ optional model) map into the 5 top-level tabs (`primary`, `social`,
//!      `promotions`, `updates`, `forums`), remapping `newsletters` -> `promotions`,
//!      mailing lists (`List-Id` + list precedence) -> `forums`, and security/shipping/
//!      receipts/trading/automated -> `updates`.
//!    - Inside `updates`, splits into the same 4 sub-labels (`receipts`, `shipping`,
//!      `security`, `notifications`).
//!    - Cross-category `needs_reply` flag runs on EVERY inbox thread in EVERY tab.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::rule_config::{
    category_id_for_slug, default_relay_allowlist, gmail_category_label_to_tab,
    normalize_category_slug, normalize_top_level_tab, normalize_updates_sub_label,
    AMAZON_SHIPPING_SENDERS, BROKERAGE_DOMAINS, BULK_MARKETING_OUTREACH_PHRASES,
    BULK_PRECEDENCE_VALUES, CALENDAR_RSVP_PREFIXES, CARRIER_DOMAINS, CAT_FORUMS, CAT_NEEDS_REPLY,
    CAT_NOTIFICATIONS, CAT_PRIMARY, CAT_PROMOTIONS, CAT_RECEIPTS, CAT_SECURITY, CAT_SHIPPING,
    CAT_SOCIAL, CAT_SPAM, CAT_UPDATES, EDITORIAL_NEWSLETTER_PHRASES, ESIGNATURE_DOMAINS,
    ESIGNATURE_NON_REQUEST_PHRASES, FORUM_DOMAINS, LINKEDIN_DOMAINS, LINKEDIN_NEWSLETTER_SENDERS,
    MEDIUM_DIGEST_HINTS, NEEDS_REPLY_ACTION_PHRASES, NEEDS_REPLY_CLOSURE_PHRASES,
    NEWSLETTER_PLATFORM_DOMAINS, NO_REPLY_LOCAL_TOKENS, OBVIOUS_SPAM_PHRASES,
    OTHER_SOCIAL_DOMAINS, PROMO_SUBJECT_PHRASES, RECEIPT_SENDER_LOCAL_PREFIXES,
    RECEIPT_SUBJECT_PHRASES, REDDIT_DOMAINS, ROBINHOOD_RECEIPT_PHRASES, SECURITY_BODY_PHRASES,
    SECURITY_DOMAINS, SECURITY_EXACT_SENDERS, SECURITY_LOCAL_PREFIXES, SECURITY_SUBJECT_PHRASES,
    SHIPPING_SUBJECT_PHRASES, SYSTEM_NOTIFICATION_DOMAINS, SYSTEM_NOTIFICATION_SUBJECT_PHRASES,
    TRADING_ALERT_PHRASES, TRAVEL_DOMAINS, TRAVEL_DOMAIN_SUBJECT_HINTS, TRAVEL_SUBJECT_PHRASES,
    USPS_DOMAINS,
};

/// Maximum body excerpt characters sent to a classification model.
pub const MAX_MODEL_BODY_CHARS: usize = 1_200;

/// Per-account classification mode (aligns with `hearth_core::AccountTabSource`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClassificationMode {
    /// Gmail account with categories on: top-level tab is inherited from Gmail `CATEGORY_*`
    /// labels with ZERO classifier rules and ZERO classifier model calls outside `updates`.
    GmailCategories,
    /// Non-Gmail IMAP or Gmail with categories off: local classifier assigns one of the 5
    /// top-level tabs (`primary`, `social`, `promotions`, `updates`, `forums`).
    #[default]
    LocalFallback,
}

impl From<hearth_core::AccountTabSource> for ClassificationMode {
    fn from(source: hearth_core::AccountTabSource) -> Self {
        match source {
            hearth_core::AccountTabSource::Gmail => Self::GmailCategories,
            hearth_core::AccountTabSource::Hearth => Self::LocalFallback,
        }
    }
}

/// How a thread classification was decided (matches `threads.classification_source`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClassificationSource {
    GmailSpam,
    GmailCategory,
    SenderRule,
    Allowlist,
    Rule,
    BulkGuard,
    Model,
    Fallback,
    Manual,
}

impl ClassificationSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::GmailSpam => "gmail_spam",
            Self::GmailCategory => "gmail_category",
            Self::SenderRule => "sender_rule",
            Self::Allowlist => "allowlist",
            Self::Rule => "rule",
            Self::BulkGuard => "bulk_guard",
            Self::Model => "model",
            Self::Fallback => "fallback",
            Self::Manual => "manual",
        }
    }

    pub fn is_rule_or_guard_decided(&self) -> bool {
        matches!(
            self,
            Self::GmailSpam
                | Self::GmailCategory
                | Self::SenderRule
                | Self::Allowlist
                | Self::Rule
                | Self::BulkGuard
        )
    }
}

/// Sender rule entry (user correction or relay allowlist), mirroring `hearth_core::SenderRule`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SenderRuleSpec {
    pub id: String,
    pub account_id: Option<String>,
    pub sender_key: String,
    pub subject_pattern: Option<String>,
    pub category_id: String,
    /// `"correction"` or `"allowlist"`
    pub source: String,
}

/// All local inputs needed by the deterministic classifier engine and model prompt builder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleInput {
    pub account_id: Option<String>,
    /// Raw sender header or email (e.g. `"Acme <billing@acme.example>"` or `"billing@acme.example"`).
    pub from_address: String,
    pub subject: String,
    pub body_excerpt: String,
    /// Message headers (keys matched case-insensitively).
    pub headers: HashMap<String, String>,
    /// Provider labels (e.g. `"SPAM"`, `"CATEGORY_PROMOTIONS"`).
    pub label_ids: Vec<String>,
    /// Whether the user has sent at least one message in this thread.
    pub has_user_sent_message: bool,
}

impl RuleInput {
    /// Parses `messages.headers_json` (either a JSON object `{ "Header": "Value" }` or an array
    /// of `{ "name": "...", "value": "..." }` pairs) into a string map.
    pub fn parse_headers_json(raw: Option<&Value>) -> HashMap<String, String> {
        let mut out = HashMap::new();
        let Some(val) = raw else {
            return out;
        };
        if let Some(obj) = val.as_object() {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    out.insert(k.clone(), s.to_string());
                } else if let Some(arr) = v.as_array() {
                    let joined = arr
                        .iter()
                        .filter_map(|item| item.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    if !joined.is_empty() {
                        out.insert(k.clone(), joined);
                    }
                }
            }
        } else if let Some(arr) = val.as_array() {
            for item in arr {
                if let (Some(name), Some(value)) = (
                    item.get("name").and_then(|v| v.as_str()),
                    item.get("value").and_then(|v| v.as_str()),
                ) {
                    out.insert(name.to_string(), value.to_string());
                }
            }
        }
        out
    }

    /// Case-insensitive header lookup.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// Case-insensitive label check.
    pub fn has_label(&self, target: &str) -> bool {
        self.label_ids
            .iter()
            .any(|l| l.trim().eq_ignore_ascii_case(target))
    }
}

/// Options controlling rule evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuleEvalOptions {
    /// When `true`, built-in default relay allowlist entries (Swappa + e-signature) are evaluated
    /// in addition to any `"allowlist"` entries in `sender_rules`.
    /// Set to `false` when `sender_rules` already comes from an authoritative DB table so user
    /// deletions of default allowlist entries are respected.
    pub include_default_allowlist: bool,
}

impl Default for RuleEvalOptions {
    fn default() -> Self {
        Self {
            include_default_allowlist: true,
        }
    }
}

/// Deterministic decision produced by the pre-model rule engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleDecision {
    /// Canonical category slug (e.g. `"needs-reply"`, `"receipts"`, `"shipping"`, ...).
    pub category: String,
    /// Canonical DB category ID (e.g. `"cat-needs-reply"`).
    pub category_id: String,
    pub source: ClassificationSource,
    /// Machine-readable rule tag (contains zero mail content or sender addresses).
    pub reason: String,
    pub matched_rule_id: Option<String>,
    pub is_bulk: bool,
    pub is_allowlisted: bool,
}

impl RuleDecision {
    fn new(
        category: &str,
        source: ClassificationSource,
        reason: impl Into<String>,
        matched_rule_id: Option<String>,
        is_bulk: bool,
        is_allowlisted: bool,
    ) -> Self {
        let canonical = normalize_category_slug(category).unwrap_or(CAT_NOTIFICATIONS);
        Self {
            category: canonical.to_string(),
            category_id: category_id_for_slug(canonical),
            source,
            reason: reason.into(),
            matched_rule_id,
            is_bulk,
            is_allowlisted,
        }
    }
}

/// Extracts and lowercases the bare email address from `"Display Name <user@domain.com>"` or `"user@domain.com"`.
pub fn extract_email_address(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let candidate = if let (Some(start), Some(end)) = (trimmed.rfind('<'), trimmed.rfind('>')) {
        if start < end {
            trimmed[start + 1..end].trim()
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    candidate
        .trim_matches(|c| c == '"' || c == '\'' || c == '<' || c == '>')
        .trim()
        .to_ascii_lowercase()
}

/// Extracts ONLY the lowercased sender domain (never the local part / full address).
pub fn extract_sender_domain(raw: &str) -> Option<String> {
    let email = extract_email_address(raw);
    let (_, domain) = email.split_once('@')?;
    let domain = domain.trim().trim_end_matches('.');
    if domain.is_empty() || domain.contains(char::is_whitespace) {
        return None;
    }
    Some(domain.to_string())
}

fn extract_local_part(email: &str) -> Option<&str> {
    let (local, _) = email.split_once('@')?;
    let local = local.trim();
    if local.is_empty() {
        None
    } else {
        Some(local)
    }
}

/// Returns `true` if `raw` matches a no-reply or automated system sender pattern.
/// Mirrors `isNoReplyAddress` in `src/ui/compose/helpers.ts` plus system daemon patterns.
pub fn is_noreply_address(raw: &str) -> bool {
    let email = extract_email_address(raw);
    let Some(local) = extract_local_part(&email) else {
        return false;
    };
    NO_REPLY_LOCAL_TOKENS
        .iter()
        .any(|token| local_contains_bounded_token(local, token))
}

fn local_contains_bounded_token(local: &str, token: &str) -> bool {
    if local == token {
        return true;
    }
    let bytes = local.as_bytes();
    let tlen = token.len();
    if tlen == 0 || tlen > bytes.len() {
        return false;
    }
    let mut start = 0;
    while let Some(rel) = local[start..].find(token) {
        let pos = start + rel;
        let before_ok = pos == 0 || is_local_delimiter(bytes[pos - 1]);
        let after_pos = pos + tlen;
        let after_ok = after_pos == bytes.len() || is_local_delimiter(bytes[after_pos]);
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn is_local_delimiter(b: u8) -> bool {
    matches!(b, b'.' | b'_' | b'+' | b'-')
}

/// Deterministic Bulk Guard predicate:
/// Returns `true` if the message has `List-Unsubscribe`, `List-Id`,
/// `Precedence: bulk|list|junk` (case-insensitive), or a no-reply sender.
pub fn is_bulk_or_noreply(input: &RuleInput) -> bool {
    if input
        .header("List-Unsubscribe")
        .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    if input
        .header("List-Id")
        .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    if let Some(prec) = input.header("Precedence") {
        let lower = prec.trim().to_ascii_lowercase();
        if BULK_PRECEDENCE_VALUES
            .iter()
            .any(|val| lower == *val || lower.split_whitespace().any(|w| w == *val))
        {
            return true;
        }
    }
    is_noreply_address(&input.from_address)
}

/// Matches a domain against a base domain (exact match or subdomain).
pub fn domain_matches(domain: &str, base: &str) -> bool {
    let d = domain.trim().trim_start_matches('.').to_ascii_lowercase();
    let b = base
        .trim()
        .trim_start_matches("*.")
        .trim_start_matches('@')
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if d.is_empty() || b.is_empty() {
        return false;
    }
    d == b || d.ends_with(&format!(".{b}"))
}

fn domain_in_list(domain: &str, list: &[&str]) -> bool {
    list.iter().any(|base| domain_matches(domain, base))
}

/// Word-boundary-aware case-insensitive phrase matcher.
/// Both `haystack_lower` and `needle_lower` must already be lowercased.
pub fn contains_phrase(haystack_lower: &str, needle_lower: &str) -> bool {
    let needle = needle_lower.trim();
    if needle.is_empty() || needle.len() > haystack_lower.len() {
        return false;
    }
    let start_alnum = needle
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric());
    let end_alnum = needle
        .chars()
        .next_back()
        .is_some_and(|c| c.is_ascii_alphanumeric());

    let mut search_from = 0;
    while let Some(rel) = haystack_lower[search_from..].find(needle) {
        let pos = search_from + rel;
        let end = pos + needle.len();
        let before_ok = if !start_alnum || pos == 0 {
            true
        } else {
            haystack_lower[..pos]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_ascii_alphanumeric())
        };
        let after_ok = if !end_alnum || end == haystack_lower.len() {
            true
        } else {
            haystack_lower[end..]
                .chars()
                .next()
                .is_none_or(|c| !c.is_ascii_alphanumeric())
        };
        if before_ok && after_ok {
            return true;
        }
        let step = haystack_lower[pos..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        search_from = pos + step;
    }
    false
}

fn contains_any_phrase(haystack_lower: &str, phrases: &[&str]) -> bool {
    phrases.iter().any(|p| contains_phrase(haystack_lower, p))
}

/// Evaluates a pipe-separated `subject_pattern` with optional `!exclusion` phrases.
///
/// - Positive terms (no leading `!`): at least one must match (if any positive terms exist).
/// - Negative terms (leading `!`): if ANY matches, the pattern does NOT match.
pub fn matches_subject_pattern(subject_lower: &str, pattern: &str) -> bool {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return true;
    }

    let mut has_positive = false;
    let mut matched_positive = false;

    for raw_part in trimmed.split('|') {
        let part = raw_part.trim().to_ascii_lowercase();
        if part.is_empty() {
            continue;
        }
        if let Some(neg) = part.strip_prefix('!') {
            let neg = neg.trim();
            if !neg.is_empty() && contains_phrase(subject_lower, neg) {
                return false;
            }
        } else {
            has_positive = true;
            if contains_phrase(subject_lower, &part) {
                matched_positive = true;
            }
        }
    }

    !has_positive || matched_positive
}

fn sender_key_matches(email: &str, domain: &str, sender_key: &str) -> bool {
    let key = sender_key.trim().to_ascii_lowercase();
    if key.is_empty() {
        return false;
    }
    if key.contains('@') && !key.starts_with('@') {
        email == key
    } else {
        domain_matches(domain, &key)
    }
}

fn is_esignature_completion_notice(subject_lower: &str) -> bool {
    contains_any_phrase(subject_lower, ESIGNATURE_NON_REQUEST_PHRASES)
}

/// Tests whether a `SenderRuleSpec` matches the given `RuleInput`.
pub fn matches_sender_rule(input: &RuleInput, rule: &SenderRuleSpec) -> bool {
    if let Some(rule_acc) = rule
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if input.account_id.as_deref().map(str::trim) != Some(rule_acc) {
            return false;
        }
    }

    let email = extract_email_address(&input.from_address);
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();
    if !sender_key_matches(&email, &domain, &rule.sender_key) {
        return false;
    }

    let subject_lower = input.subject.to_ascii_lowercase();

    // Relay allowlist entries MUST match a non-empty subject pattern (sender + subject, never bare sender).
    if rule.source.eq_ignore_ascii_case("allowlist") {
        let Some(pattern) = rule
            .subject_pattern
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return false;
        };
        // Guard e-signature allowlist entries so completed/signed/declined/voided notices NEVER
        // land in Needs Reply even if a custom/seeded pattern omitted `!completed` exclusions.
        if domain_in_list(&domain, ESIGNATURE_DOMAINS) && is_esignature_completion_notice(&subject_lower)
        {
            return false;
        }
        return matches_subject_pattern(&subject_lower, pattern);
    }

    match rule
        .subject_pattern
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(pattern) => matches_subject_pattern(&subject_lower, pattern),
        None => true,
    }
}

/// Computes rule specificity so exact-address + subject-pattern corrections beat domain-only ones.
fn rule_specificity(rule: &SenderRuleSpec) -> u8 {
    let mut score = 0u8;
    if rule
        .account_id
        .as_deref()
        .is_some_and(|a| !a.trim().is_empty())
    {
        score += 4;
    }
    let key = rule.sender_key.trim();
    if key.contains('@') && !key.starts_with('@') {
        score += 2;
    }
    if rule
        .subject_pattern
        .as_deref()
        .is_some_and(|p| !p.trim().is_empty())
    {
        score += 1;
    }
    score
}

/// Evaluates whether `input` matches a relay allowlist entry (checking `sender_rules` plus
/// built-in defaults when `options.include_default_allowlist` is `true`).
pub fn match_relay_allowlist(
    input: &RuleInput,
    sender_rules: &[SenderRuleSpec],
    options: RuleEvalOptions,
) -> Option<RuleDecision> {
    let is_bulk = is_bulk_or_noreply(input);

    let best_explicit = sender_rules
        .iter()
        .filter(|r| r.source.eq_ignore_ascii_case("allowlist"))
        .filter(|r| matches_sender_rule(input, r))
        .max_by_key(|r| rule_specificity(r));

    if let Some(rule) = best_explicit {
        let cat = normalize_category_slug(&rule.category_id).unwrap_or(CAT_NEEDS_REPLY);
        return Some(RuleDecision::new(
            cat,
            ClassificationSource::Allowlist,
            format!("allowlist:{}", rule.id),
            Some(rule.id.clone()),
            is_bulk,
            true,
        ));
    }

    if options.include_default_allowlist {
        for rule in default_relay_allowlist() {
            if matches_sender_rule(input, &rule) {
                let cat = normalize_category_slug(&rule.category_id).unwrap_or(CAT_NEEDS_REPLY);
                return Some(RuleDecision::new(
                    cat,
                    ClassificationSource::Allowlist,
                    format!("allowlist:{}", rule.id),
                    Some(rule.id),
                    is_bulk,
                    true,
                ));
            }
        }
    }

    None
}

/// Result of evaluating the cross-category Needs Reply flag on an inbox thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NeedsReplyDecision {
    pub needs_reply: bool,
    /// Provenance when flagged (`SenderRule`, `Allowlist`, `Rule`) or explicitly blocked by `BulkGuard`.
    pub source: Option<ClassificationSource>,
    pub reason: String,
    pub matched_rule_id: Option<String>,
    pub is_bulk: bool,
    pub is_allowlisted: bool,
}

/// Result of evaluating deterministic 5-tab rules in fallback mode (`ClassificationMode::LocalFallback`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FallbackTabDecision {
    /// Canonical top-level tab slug (`primary`, `social`, `promotions`, `updates`, `forums`, or `spam`).
    pub tab: String,
    /// Canonical DB category ID (`cat-<tab>`).
    pub tab_id: String,
    pub source: ClassificationSource,
    pub reason: String,
    pub matched_rule_id: Option<String>,
    /// Pre-resolved Updates sub-label when `tab == "updates"` and already known by rule/correction.
    pub sub_category: Option<String>,
    pub sub_source: Option<ClassificationSource>,
    pub sub_reason: Option<String>,
    pub is_bulk: bool,
}

impl FallbackTabDecision {
    #[allow(clippy::too_many_arguments)]
    fn new(
        tab: &str,
        source: ClassificationSource,
        reason: impl Into<String>,
        matched_rule_id: Option<String>,
        sub_category: Option<&str>,
        sub_source: Option<ClassificationSource>,
        sub_reason: Option<impl Into<String>>,
        is_bulk: bool,
    ) -> Self {
        let canonical_tab = if tab == CAT_SPAM {
            CAT_SPAM
        } else {
            normalize_top_level_tab(tab).unwrap_or(CAT_PRIMARY)
        };
        let canonical_sub = if canonical_tab == CAT_UPDATES {
            sub_category.and_then(normalize_updates_sub_label)
        } else {
            None
        };
        Self {
            tab: canonical_tab.to_string(),
            tab_id: category_id_for_slug(canonical_tab),
            source,
            reason: reason.into(),
            matched_rule_id,
            sub_category: canonical_sub.map(ToString::to_string),
            sub_source: if canonical_sub.is_some() {
                sub_source
            } else {
                None
            },
            sub_reason: if canonical_sub.is_some() {
                sub_reason.map(Into::into)
            } else {
                None
            },
            is_bulk,
        }
    }
}

/// Resolves a Gmail `CATEGORY_*` label from a label list into a canonical top-level tab slug.
/// Scans in reverse order so if labels were appended chronologically, the latest label wins.
pub fn resolve_gmail_category_from_label_ids<S: AsRef<str>>(label_ids: &[S]) -> Option<&'static str> {
    label_ids
        .iter()
        .rev()
        .find_map(|label| gmail_category_label_to_tab(label.as_ref()))
}

/// Resolves the top-level tab slug from per-message label lists ordered oldest-to-newest.
/// If a thread has multiple `CATEGORY_*` labels across its messages, the LATEST message's
/// category label wins.
pub fn resolve_gmail_category_from_messages<S: AsRef<str>>(
    messages_oldest_to_newest: &[&[S]],
) -> Option<&'static str> {
    messages_oldest_to_newest
        .iter()
        .rev()
        .find_map(|labels| resolve_gmail_category_from_label_ids(labels))
}

/// Resolves the top-level Gmail category tab preferring `latest_message_labels` over `thread_labels`.
pub fn resolve_gmail_category_for_input(
    latest_message_labels: Option<&[String]>,
    thread_labels: &[String],
) -> Option<&'static str> {
    if let Some(latest) = latest_message_labels {
        if let Some(tab) = resolve_gmail_category_from_label_ids(latest) {
            return Some(tab);
        }
    }
    resolve_gmail_category_from_label_ids(thread_labels)
}

/// Evaluates the cross-category `needs_reply` flag deterministically (ZERO model calls).
///
/// Runs on EVERY inbox thread in EVERY tab (both Gmail categories-on and fallback modes):
/// 1. `SPAM` -> `false`
/// 2. User correction (`source == "correction"` targeting `needs-reply`) -> `true` (`SenderRule`)
/// 3. Relay allowlist (Swappa buyer comments/offers, e-signature requests excluding completions) -> `true` (`Allowlist`)
/// 4. Bulk guard (`is_bulk_or_noreply`): non-allowlisted bulk/no-reply is NEVER flagged `needs_reply` (`BulkGuard`)
/// 5. Calendar RSVPs, automated domains, obvious spam/scams, closures/FYI -> `false`
/// 6. Non-bulk human direct question (`?`), action/reply request phrase, or active user-replied thread -> `true` (`Rule`)
pub fn evaluate_needs_reply(
    input: &RuleInput,
    sender_rules: &[SenderRuleSpec],
    options: RuleEvalOptions,
) -> NeedsReplyDecision {
    let is_bulk = is_bulk_or_noreply(input);

    if input.has_label("SPAM") {
        return NeedsReplyDecision {
            needs_reply: false,
            source: None,
            reason: "needs_reply:spam_excluded".to_string(),
            matched_rule_id: None,
            is_bulk,
            is_allowlisted: false,
        };
    }

    // User correction explicitly targeting `needs-reply`.
    if let Some(correction) = sender_rules
        .iter()
        .filter(|r| r.source.eq_ignore_ascii_case("correction"))
        .filter(|r| normalize_category_slug(&r.category_id) == Some(CAT_NEEDS_REPLY))
        .filter(|r| matches_sender_rule(input, r))
        .max_by_key(|r| rule_specificity(r))
    {
        return NeedsReplyDecision {
            needs_reply: true,
            source: Some(ClassificationSource::SenderRule),
            reason: format!("sender_rule:{}", correction.id),
            matched_rule_id: Some(correction.id.clone()),
            is_bulk,
            is_allowlisted: false,
        };
    }

    // Narrow relay allowlist (Swappa buyer comments/offers, e-signature signature requests).
    if let Some(allow) = match_relay_allowlist(input, sender_rules, options) {
        if allow.category == CAT_NEEDS_REPLY {
            return NeedsReplyDecision {
                needs_reply: true,
                source: Some(ClassificationSource::Allowlist),
                reason: allow.reason,
                matched_rule_id: allow.matched_rule_id,
                is_bulk,
                is_allowlisted: true,
            };
        }
    }

    // Hard bulk guard: non-allowlisted bulk/no-reply mail can NEVER be flagged `needs_reply`.
    if is_bulk {
        return NeedsReplyDecision {
            needs_reply: false,
            source: Some(ClassificationSource::BulkGuard),
            reason: "bulk_guard:excluded".to_string(),
            matched_rule_id: None,
            is_bulk: true,
            is_allowlisted: false,
        };
    }

    let email = extract_email_address(&input.from_address);
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();
    let subject_lower = input.subject.trim().to_ascii_lowercase();
    let body_lower = input.body_excerpt.trim().to_ascii_lowercase();
    let combined = format!("{subject_lower}\n{body_lower}");

    // Calendar RSVP replies ("Accepted:", "Declined:", "Tentative:", etc.) from human senders
    // do NOT require a reply.
    if CALENDAR_RSVP_PREFIXES
        .iter()
        .any(|prefix| subject_lower.starts_with(prefix))
        || email == "calendar-notification@google.com"
    {
        return NeedsReplyDecision {
            needs_reply: false,
            source: None,
            reason: "needs_reply:calendar_rsvp_excluded".to_string(),
            matched_rule_id: None,
            is_bulk: false,
            is_allowlisted: false,
        };
    }

    // Known automated / non-human platforms are excluded even if a message lacked bulk headers.
    if domain_in_list(&domain, ESIGNATURE_DOMAINS)
        || domain_in_list(&domain, REDDIT_DOMAINS)
        || domain_in_list(&domain, LINKEDIN_DOMAINS)
        || domain_in_list(&domain, NEWSLETTER_PLATFORM_DOMAINS)
        || domain_in_list(&domain, USPS_DOMAINS)
        || domain_in_list(&domain, CARRIER_DOMAINS)
        || domain_in_list(&domain, SECURITY_DOMAINS)
        || domain_in_list(&domain, FORUM_DOMAINS)
    {
        return NeedsReplyDecision {
            needs_reply: false,
            source: None,
            reason: "needs_reply:automated_domain_excluded".to_string(),
            matched_rule_id: None,
            is_bulk: false,
            is_allowlisted: false,
        };
    }

    // Obvious phishing/scams must never be flagged Needs Reply.
    if contains_any_phrase(&combined, OBVIOUS_SPAM_PHRASES) {
        return NeedsReplyDecision {
            needs_reply: false,
            source: None,
            reason: "needs_reply:spam_signal_excluded".to_string(),
            matched_rule_id: None,
            is_bulk: false,
            is_allowlisted: false,
        };
    }

    let has_question = subject_lower.contains('?') || body_lower.contains('?');
    let has_action_request = contains_any_phrase(&combined, NEEDS_REPLY_ACTION_PHRASES);
    let is_closure_or_fyi = !has_question
        && !has_action_request
        && (subject_lower.starts_with("fyi")
            || contains_any_phrase(&combined, NEEDS_REPLY_CLOSURE_PHRASES));

    if is_closure_or_fyi {
        return NeedsReplyDecision {
            needs_reply: false,
            source: None,
            reason: "needs_reply:closure_or_fyi".to_string(),
            matched_rule_id: None,
            is_bulk: false,
            is_allowlisted: false,
        };
    }

    if has_question || has_action_request || input.has_user_sent_message {
        // Double-check through `apply_bulk_guard` as defense in depth.
        let (guarded, remapped) = apply_bulk_guard(input, CAT_NEEDS_REPLY, false);
        if !remapped && guarded == CAT_NEEDS_REPLY {
            return NeedsReplyDecision {
                needs_reply: true,
                source: Some(ClassificationSource::Rule),
                reason: "needs_reply:human_reply_signal".to_string(),
                matched_rule_id: None,
                is_bulk: false,
                is_allowlisted: false,
            };
        }
    }

    NeedsReplyDecision {
        needs_reply: false,
        source: None,
        reason: "needs_reply:no_signal".to_string(),
        matched_rule_id: None,
        is_bulk: false,
        is_allowlisted: false,
    }
}

/// Evaluates deterministic rules STRICTLY for the 4 Updates sub-labels:
/// `receipts`, `shipping`, `security`, `notifications`.
///
/// Precedence:
/// 1. User correction (`sender_rules` with `source == "correction"` targeting one of the 4 Updates sub-labels)
/// 2. Security (`security`)
/// 3. Shipping (`shipping`)
/// 4. Receipts (`receipts`)
/// 5. Deterministic Notifications (trading alerts, calendar RSVPs, e-signature notices,
///    Swappa status, known CI/dev/system notification domains & subjects)
/// 6. Returns `None` for undecided Updates threads so the router may invoke the model
///    (restricted strictly to `["receipts", "shipping", "security", "notifications"]`)
///    or fall back to `notifications`.
pub fn evaluate_updates_sub_label_rules(
    input: &RuleInput,
    sender_rules: &[SenderRuleSpec],
) -> Option<RuleDecision> {
    let is_bulk = is_bulk_or_noreply(input);

    // 1. User correction targeting one of the 4 Updates sub-labels.
    if let Some(correction) = sender_rules
        .iter()
        .filter(|r| r.source.eq_ignore_ascii_case("correction"))
        .filter(|r| normalize_updates_sub_label(&r.category_id).is_some())
        .filter(|r| matches_sender_rule(input, r))
        .max_by_key(|r| rule_specificity(r))
    {
        if let Some(sub) = normalize_updates_sub_label(&correction.category_id) {
            return Some(RuleDecision::new(
                sub,
                ClassificationSource::SenderRule,
                format!("sender_rule:{}", correction.id),
                Some(correction.id.clone()),
                is_bulk,
                false,
            ));
        }
    }

    let email = extract_email_address(&input.from_address);
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();
    let local = extract_local_part(&email).unwrap_or_default();
    let subject_lower = input.subject.trim().to_ascii_lowercase();
    let body_lower = input.body_excerpt.to_ascii_lowercase();
    let is_promo_subj = is_promo_subject(&subject_lower);

    // 2. Security & Account — STRICTLY BEFORE Shipping & Receipts.
    if let Some(reason) = match_security_rule(
        &email,
        &domain,
        local,
        &subject_lower,
        &body_lower,
        is_bulk,
    ) {
        return Some(RuleDecision::new(
            CAT_SECURITY,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    // 3. Shipping & Deliveries (USPS, carriers, merchant shipping, travel).
    if let Some(reason) = match_shipping_rule(
        &email,
        &domain,
        &subject_lower,
        is_bulk,
        false,
        is_promo_subj,
    ) {
        return Some(RuleDecision::new(
            CAT_SHIPPING,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    // 4. Receipts & Purchases (excludes promotions & trading alerts).
    if let Some(reason) = match_receipts_rule(
        &domain,
        local,
        &subject_lower,
        is_bulk,
        false,
        is_promo_subj,
    ) {
        return Some(RuleDecision::new(
            CAT_RECEIPTS,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    // 5. High-precision deterministic Updates -> Notifications rules.
    if let Some(reason) = match_trading_alert_rule(&domain, &subject_lower, false, is_promo_subj) {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    if CALENDAR_RSVP_PREFIXES
        .iter()
        .any(|prefix| subject_lower.starts_with(prefix))
        || email == "calendar-notification@google.com"
    {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            "notifications:calendar_rsvp",
            None,
            is_bulk,
            false,
        ));
    }

    if domain_in_list(&domain, ESIGNATURE_DOMAINS) {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            "notifications:esignature_status",
            None,
            is_bulk,
            false,
        ));
    }

    if domain_matches(&domain, "swappa.com") && is_bulk {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            "notifications:swappa_other",
            None,
            is_bulk,
            false,
        ));
    }

    if domain_in_list(&domain, SYSTEM_NOTIFICATION_DOMAINS) {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            "notifications:system_domain",
            None,
            is_bulk,
            false,
        ));
    }

    if contains_any_phrase(&subject_lower, SYSTEM_NOTIFICATION_SUBJECT_PHRASES) {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            "notifications:status_subject",
            None,
            is_bulk,
            false,
        ));
    }

    // Undecided Updates thread -> allow model (choosing strictly among the 4 Updates sub-labels)
    // or fall back to `notifications`.
    None
}

/// Evaluates deterministic 5-tab rules for fallback mode (`ClassificationMode::LocalFallback`:
/// non-Gmail IMAP or Gmail with categories off).
///
/// Rules remapping (Gu's decision 3):
/// - `social` -> `social`
/// - `promotions` AND `newsletters` -> `promotions`
/// - `security` / `shipping` / `receipts` / trading alerts / automated -> `updates` (with sub-label)
/// - mailing lists (`List-Id` + list precedence / forum domains) -> `forums`
/// - undecided human / rest -> returns `None` (model or fallback to `primary`)
pub fn evaluate_fallback_tab_rules(
    input: &RuleInput,
    sender_rules: &[SenderRuleSpec],
) -> Option<FallbackTabDecision> {
    let is_bulk = is_bulk_or_noreply(input);

    // 1. Provider Spam (`SPAM` label) -> `spam`
    if input.has_label("SPAM") {
        return Some(FallbackTabDecision::new(
            CAT_SPAM,
            ClassificationSource::GmailSpam,
            "gmail_spam",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    // 2. User corrections (`source == "correction"`, excluding `needs-reply` which is a flag).
    if let Some(correction) = sender_rules
        .iter()
        .filter(|r| r.source.eq_ignore_ascii_case("correction"))
        .filter(|r| normalize_category_slug(&r.category_id) != Some(CAT_NEEDS_REPLY))
        .filter(|r| matches_sender_rule(input, r))
        .max_by_key(|r| rule_specificity(r))
    {
        if let Some(sub) = normalize_updates_sub_label(&correction.category_id) {
            return Some(FallbackTabDecision::new(
                CAT_UPDATES,
                ClassificationSource::SenderRule,
                format!("sender_rule:{}", correction.id),
                Some(correction.id.clone()),
                Some(sub),
                Some(ClassificationSource::SenderRule),
                Some(format!("sender_rule:{}", correction.id)),
                is_bulk,
            ));
        }
        if let Some(tab) = normalize_top_level_tab(&correction.category_id) {
            return Some(FallbackTabDecision::new(
                tab,
                ClassificationSource::SenderRule,
                format!("sender_rule:{}", correction.id),
                Some(correction.id.clone()),
                None,
                None,
                None::<&str>,
                is_bulk,
            ));
        }
        if normalize_category_slug(&correction.category_id) == Some(CAT_SPAM) {
            return Some(FallbackTabDecision::new(
                CAT_SPAM,
                ClassificationSource::SenderRule,
                format!("sender_rule:{}", correction.id),
                Some(correction.id.clone()),
                None,
                None,
                None::<&str>,
                is_bulk,
            ));
        }
    }

    let email = extract_email_address(&input.from_address);
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();
    let local = extract_local_part(&email).unwrap_or_default();
    let subject_lower = input.subject.trim().to_ascii_lowercase();
    let body_lower = input.body_excerpt.to_ascii_lowercase();
    let has_gmail_promo = input.has_label("CATEGORY_PROMOTIONS");
    let is_promo_subj = is_promo_subject(&subject_lower);

    // 3a. Security -> `updates` (sub: `security`)
    if let Some(reason) = match_security_rule(
        &email,
        &domain,
        local,
        &subject_lower,
        &body_lower,
        is_bulk,
    ) {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            reason,
            None,
            Some(CAT_SECURITY),
            Some(ClassificationSource::Rule),
            Some(reason),
            is_bulk,
        ));
    }

    // 3b. Shipping -> `updates` (sub: `shipping`)
    if let Some(reason) = match_shipping_rule(
        &email,
        &domain,
        &subject_lower,
        is_bulk,
        has_gmail_promo,
        is_promo_subj,
    ) {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            reason,
            None,
            Some(CAT_SHIPPING),
            Some(ClassificationSource::Rule),
            Some(reason),
            is_bulk,
        ));
    }

    // 3c. Receipts -> `updates` (sub: `receipts`)
    if let Some(reason) = match_receipts_rule(
        &domain,
        local,
        &subject_lower,
        is_bulk,
        has_gmail_promo,
        is_promo_subj,
    ) {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            reason,
            None,
            Some(CAT_RECEIPTS),
            Some(ClassificationSource::Rule),
            Some(reason),
            is_bulk,
        ));
    }

    // 3d. Social -> `social`
    if let Some(reason) = match_social_rule(&email, &domain, &subject_lower, is_bulk) {
        return Some(FallbackTabDecision::new(
            CAT_SOCIAL,
            ClassificationSource::Rule,
            reason,
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    // 3e. Trading alerts -> `updates` (sub: `notifications`)
    if let Some(reason) =
        match_trading_alert_rule(&domain, &subject_lower, has_gmail_promo, is_promo_subj)
    {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            reason,
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some(reason),
            is_bulk,
        ));
    }

    // 3f. Calendar RSVPs -> `updates` (sub: `notifications`)
    if CALENDAR_RSVP_PREFIXES
        .iter()
        .any(|prefix| subject_lower.starts_with(prefix))
        || email == "calendar-notification@google.com"
    {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            "updates:calendar_rsvp",
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some("notifications:calendar_rsvp"),
            is_bulk,
        ));
    }

    // 3g. Newsletters & editorial digests -> `promotions` (Gu's decision 3)
    if is_linkedin_newsletter(&email, &domain, &subject_lower) {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:linkedin_editors",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    if domain_in_list(&domain, NEWSLETTER_PLATFORM_DOMAINS) {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:newsletter_platform",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    if domain_matches(&domain, "medium.com")
        && (is_bulk || contains_any_phrase(&subject_lower, MEDIUM_DIGEST_HINTS))
    {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:medium_digest",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    // 3h. E-signature status notices & non-allowlisted Swappa -> `updates` (or promo for Swappa deals)
    if domain_in_list(&domain, ESIGNATURE_DOMAINS) {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            "updates:esignature_status",
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some("notifications:esignature_status"),
            is_bulk,
        ));
    }

    if domain_matches(&domain, "swappa.com") && is_bulk {
        if has_gmail_promo || is_promo_subj {
            return Some(FallbackTabDecision::new(
                CAT_PROMOTIONS,
                ClassificationSource::Rule,
                "promotions:swappa_promo",
                None,
                None,
                None,
                None::<&str>,
                is_bulk,
            ));
        }
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            "updates:swappa_other",
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some("notifications:swappa_other"),
            is_bulk,
        ));
    }

    // 3i. Mailing lists / Forums (`List-Id` + list precedence / `List-Post` / known forum domains)
    if let Some(reason) = match_forums_rule(input, &domain, has_gmail_promo, is_promo_subj) {
        return Some(FallbackTabDecision::new(
            CAT_FORUMS,
            ClassificationSource::Rule,
            reason,
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    // 3j. Remaining bulk/automated routing (only when bulk, no-reply, or Gmail CATEGORY_PROMOTIONS)
    if !is_bulk && !has_gmail_promo {
        return None;
    }

    if has_gmail_promo || is_promo_subj {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:promo_signal",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    if domain_in_list(&domain, SYSTEM_NOTIFICATION_DOMAINS) {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            "updates:system_domain",
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some("notifications:system_domain"),
            is_bulk,
        ));
    }

    if contains_any_phrase(&subject_lower, SYSTEM_NOTIFICATION_SUBJECT_PHRASES) {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            "updates:status_subject",
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some("notifications:status_subject"),
            is_bulk,
        ));
    }

    if contains_any_phrase(&subject_lower, BULK_MARKETING_OUTREACH_PHRASES) {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:bulk_outreach",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    if contains_any_phrase(&subject_lower, EDITORIAL_NEWSLETTER_PHRASES) {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:editorial_newsletter",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    let has_list_id = input
        .header("List-Id")
        .is_some_and(|v| !v.trim().is_empty());
    let has_list_unsub = input
        .header("List-Unsubscribe")
        .is_some_and(|v| !v.trim().is_empty());

    if has_list_id && !has_list_unsub {
        return Some(FallbackTabDecision::new(
            CAT_FORUMS,
            ClassificationSource::Rule,
            "forums:list_id_only",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    if is_noreply_address(&input.from_address) && !has_list_unsub && !has_list_id {
        return Some(FallbackTabDecision::new(
            CAT_UPDATES,
            ClassificationSource::Rule,
            "updates:generic_noreply",
            None,
            Some(CAT_NOTIFICATIONS),
            Some(ClassificationSource::Rule),
            Some("notifications:generic_noreply"),
            is_bulk,
        ));
    }

    if has_list_unsub || has_list_id {
        return Some(FallbackTabDecision::new(
            CAT_PROMOTIONS,
            ClassificationSource::Rule,
            "promotions:bulk_list",
            None,
            None,
            None,
            None::<&str>,
            is_bulk,
        ));
    }

    Some(FallbackTabDecision::new(
        CAT_UPDATES,
        ClassificationSource::Rule,
        "updates:generic_bulk",
        None,
        Some(CAT_NOTIFICATIONS),
        Some(ClassificationSource::Rule),
        Some("notifications:generic_bulk"),
        is_bulk,
    ))
}

fn match_forums_rule(
    input: &RuleInput,
    domain: &str,
    has_gmail_promo: bool,
    is_promo_subj: bool,
) -> Option<&'static str> {
    if has_gmail_promo || is_promo_subj {
        return None;
    }
    if domain_in_list(domain, FORUM_DOMAINS) {
        return Some("forums:known_domain");
    }
    let has_list_id = input
        .header("List-Id")
        .is_some_and(|v| !v.trim().is_empty());
    if !has_list_id {
        return None;
    }
    let has_list_precedence = input.header("Precedence").is_some_and(|v| {
        v.trim()
            .to_ascii_lowercase()
            .split_whitespace()
            .any(|w| w == "list")
    });
    let has_list_post = input
        .header("List-Post")
        .is_some_and(|v| !v.trim().is_empty());
    let has_x_mailing_list = input
        .header("X-Mailing-List")
        .is_some_and(|v| !v.trim().is_empty());

    if has_list_precedence || has_list_post || has_x_mailing_list {
        return Some("forums:mailing_list");
    }
    None
}

/// Evaluates the deterministic pre-model rule engine (backwards-compatible entry point).
///
/// Uses default relay allowlist entries automatically when `sender_rules` contains no
/// `"allowlist"` entries. Prefer [`evaluate_fallback_tab_rules`],
/// [`evaluate_updates_sub_label_rules`], and [`evaluate_needs_reply`] for the two-mode #112 pipeline.
pub fn evaluate_rules(input: &RuleInput, sender_rules: &[SenderRuleSpec]) -> Option<RuleDecision> {
    let has_explicit_allowlist = sender_rules
        .iter()
        .any(|r| r.source.eq_ignore_ascii_case("allowlist"));
    evaluate_rules_with_options(
        input,
        sender_rules,
        RuleEvalOptions {
            include_default_allowlist: !has_explicit_allowlist,
        },
    )
}

/// Evaluates deterministic pre-model rules with explicit options (never emits retired
/// `newsletters` or `important`).
pub fn evaluate_rules_with_options(
    input: &RuleInput,
    sender_rules: &[SenderRuleSpec],
    options: RuleEvalOptions,
) -> Option<RuleDecision> {
    let is_bulk = is_bulk_or_noreply(input);

    if input.has_label("SPAM") {
        return Some(RuleDecision::new(
            CAT_SPAM,
            ClassificationSource::GmailSpam,
            "gmail_spam",
            None,
            is_bulk,
            false,
        ));
    }

    if let Some(correction) = sender_rules
        .iter()
        .filter(|r| r.source.eq_ignore_ascii_case("correction"))
        .filter(|r| matches_sender_rule(input, r))
        .max_by_key(|r| rule_specificity(r))
    {
        if let Some(cat) = normalize_category_slug(&correction.category_id) {
            return Some(RuleDecision::new(
                cat,
                ClassificationSource::SenderRule,
                format!("sender_rule:{}", correction.id),
                Some(correction.id.clone()),
                is_bulk,
                false,
            ));
        }
    }

    if let Some(allow_decision) = match_relay_allowlist(input, sender_rules, options) {
        return Some(allow_decision);
    }

    if let Some(fallback_dec) = evaluate_fallback_tab_rules(input, sender_rules) {
        let cat = fallback_dec.sub_category.unwrap_or(fallback_dec.tab);
        return Some(RuleDecision::new(
            &cat,
            fallback_dec.source,
            fallback_dec.reason,
            fallback_dec.matched_rule_id,
            is_bulk,
            false,
        ));
    }

    None
}

fn is_promo_subject(subject_lower: &str) -> bool {
    contains_any_phrase(subject_lower, PROMO_SUBJECT_PHRASES)
}

fn subject_looks_like_human_question(subject_lower: &str) -> bool {
    let trimmed = subject_lower.trim();
    if trimmed.ends_with('?') {
        return true;
    }
    trimmed.starts_with("re:")
        && (trimmed.contains('?')
            || contains_phrase(trimmed, "question")
            || contains_phrase(trimmed, "can you")
            || contains_phrase(trimmed, "could you"))
}

fn match_security_rule(
    email: &str,
    domain: &str,
    local: &str,
    subject_lower: &str,
    body_lower: &str,
    is_bulk: bool,
) -> Option<&'static str> {
    if SECURITY_EXACT_SENDERS.contains(&email) {
        return Some("security:known_sender");
    }
    if domain_in_list(domain, SECURITY_DOMAINS) {
        return Some("security:google_account");
    }
    if SECURITY_LOCAL_PREFIXES
        .iter()
        .any(|prefix| local_contains_bounded_token(local, prefix))
    {
        return Some("security:sender_prefix");
    }
    if contains_any_phrase(subject_lower, SECURITY_SUBJECT_PHRASES) {
        return Some("security:subject_signal");
    }
    if is_bulk && contains_any_phrase(body_lower, SECURITY_BODY_PHRASES) {
        return Some("security:body_fraud_or_otp");
    }
    None
}

fn match_shipping_rule(
    email: &str,
    domain: &str,
    subject_lower: &str,
    is_bulk: bool,
    has_gmail_promo: bool,
    is_promo_subj: bool,
) -> Option<&'static str> {
    // USPS (Informed Delivery digests, mailpieces, tracking)
    if domain_in_list(domain, USPS_DOMAINS) {
        return Some("shipping:usps");
    }

    // Amazon dedicated shipment senders
    if AMAZON_SHIPPING_SENDERS.contains(&email) {
        return Some("shipping:amazon_sender");
    }

    // Carrier domains (UPS, FedEx, DHL, etc.) — exclude billing invoices & promos
    if domain_in_list(domain, CARRIER_DOMAINS)
        && !has_gmail_promo
        && !is_promo_subj
        && !contains_phrase(subject_lower, "invoice")
        && !contains_phrase(subject_lower, "billing statement")
    {
        return Some("shipping:carrier_domain");
    }

    // Any merchant shipping/delivery subject (guard against promos & human questions)
    if !has_gmail_promo
        && !is_promo_subj
        && (is_bulk || !subject_looks_like_human_question(subject_lower))
        && contains_any_phrase(subject_lower, SHIPPING_SUBJECT_PHRASES)
    {
        return Some("shipping:subject_signal");
    }

    // Travel confirmations, flights, hotels, car rentals, boarding passes, e-tickets
    if !has_gmail_promo
        && !is_promo_subj
        && !contains_phrase(subject_lower, "refund")
        && !contains_phrase(subject_lower, "refunded")
    {
        if contains_any_phrase(subject_lower, TRAVEL_SUBJECT_PHRASES)
            && (is_bulk || !subject_looks_like_human_question(subject_lower))
        {
            return Some("shipping:travel_subject");
        }
        if domain_in_list(domain, TRAVEL_DOMAINS)
            && contains_any_phrase(subject_lower, TRAVEL_DOMAIN_SUBJECT_HINTS)
        {
            return Some("shipping:travel_domain");
        }
    }

    None
}

fn is_trading_order_alert(domain: &str, subject_lower: &str) -> bool {
    if domain_in_list(domain, BROKERAGE_DOMAINS)
        && contains_any_phrase(subject_lower, TRADING_ALERT_PHRASES)
    {
        return true;
    }
    contains_any_phrase(
        subject_lower,
        &[
            "order executed",
            "order filled",
            "order replaced",
            "limit order",
            "market order",
            "trade confirmation",
        ],
    )
}

fn match_receipts_rule(
    domain: &str,
    local: &str,
    subject_lower: &str,
    is_bulk: bool,
    has_gmail_promo: bool,
    is_promo_subj: bool,
) -> Option<&'static str> {
    // Receipts MUST NOT match promotions/sales or Gmail CATEGORY_PROMOTIONS.
    if has_gmail_promo || is_promo_subj {
        return None;
    }

    // Completed/status notices from e-signature platforms belong in Notifications,
    // even when the signed document title mentions "Invoice", "Lease", or "Subscription".
    if domain_in_list(domain, ESIGNATURE_DOMAINS) {
        return None;
    }

    // Receipts MUST NOT swallow brokerage/Robinhood trading order alerts.
    if is_trading_order_alert(domain, subject_lower) {
        return None;
    }

    // Robinhood card statements & payments -> Receipts
    if domain_matches(domain, "robinhood.com")
        && contains_any_phrase(subject_lower, ROBINHOOD_RECEIPT_PHRASES)
    {
        return Some("receipts:robinhood_statement_or_payment");
    }

    // Avoid hijacking conversational human questions like "Did you get the invoice yet?"
    if !is_bulk && subject_looks_like_human_question(subject_lower) {
        return None;
    }

    if contains_any_phrase(subject_lower, RECEIPT_SUBJECT_PHRASES) {
        return Some("receipts:subject_signal");
    }

    // Known billing/receipt sender local prefixes (when not a sale/promo)
    if RECEIPT_SENDER_LOCAL_PREFIXES
        .iter()
        .any(|prefix| local_contains_bounded_token(local, prefix))
        && !contains_any_phrase(subject_lower, SYSTEM_NOTIFICATION_SUBJECT_PHRASES)
    {
        return Some("receipts:billing_sender");
    }

    None
}

fn is_linkedin_newsletter(email: &str, domain: &str, subject_lower: &str) -> bool {
    if !domain_in_list(domain, LINKEDIN_DOMAINS) {
        return false;
    }
    if LINKEDIN_NEWSLETTER_SENDERS.contains(&email) {
        return true;
    }
    contains_phrase(subject_lower, "linkedin news")
        || contains_phrase(subject_lower, "daily rundown")
        || contains_phrase(subject_lower, "editors' picks")
}

fn match_social_rule(
    email: &str,
    domain: &str,
    subject_lower: &str,
    is_bulk: bool,
) -> Option<&'static str> {
    // Reddit (including digests, replies, notifications)
    if domain_in_list(domain, REDDIT_DOMAINS) {
        return Some("social:reddit");
    }

    // LinkedIn (including "messaged you"), EXCEPT security (already handled) and editors (-> Newsletters)
    if domain_in_list(domain, LINKEDIN_DOMAINS) {
        if is_linkedin_newsletter(email, domain, subject_lower) {
            return None;
        }
        return Some("social:linkedin");
    }

    if is_bulk && domain_in_list(domain, OTHER_SOCIAL_DOMAINS) {
        return Some("social:network_domain");
    }

    None
}

fn match_trading_alert_rule(
    domain: &str,
    subject_lower: &str,
    has_gmail_promo: bool,
    is_promo_subj: bool,
) -> Option<&'static str> {
    if is_trading_order_alert(domain, subject_lower) {
        return Some("notifications:trading_alert");
    }
    // Remaining non-promo Robinhood automated status/price alerts -> Notifications
    if domain_matches(domain, "robinhood.com") && !has_gmail_promo && !is_promo_subj {
        return Some("notifications:robinhood_alert");
    }
    None
}

/// Infers the best non-`needs-reply` category for a bulk/no-reply message caught by the Bulk Guard.
/// Maps newsletters into `promotions`, mailing lists into `forums`, and other bulk into `notifications`.
pub fn infer_bulk_fallback_category(input: &RuleInput) -> &'static str {
    let subject_lower = input.subject.to_ascii_lowercase();
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();
    let has_gmail_promo = input.has_label("CATEGORY_PROMOTIONS");
    let is_promo_subj = is_promo_subject(&subject_lower);

    if has_gmail_promo
        || is_promo_subj
        || contains_any_phrase(&subject_lower, BULK_MARKETING_OUTREACH_PHRASES)
        || domain_in_list(&domain, NEWSLETTER_PLATFORM_DOMAINS)
        || contains_any_phrase(&subject_lower, EDITORIAL_NEWSLETTER_PHRASES)
    {
        return CAT_PROMOTIONS;
    }
    if match_forums_rule(input, &domain, has_gmail_promo, is_promo_subj).is_some() {
        return CAT_FORUMS;
    }
    CAT_NOTIFICATIONS
}

/// Applies the deterministic Bulk Guard to a proposed label.
///
/// Guarantees that a non-allowlisted bulk or no-reply message can NEVER land in `needs-reply`,
/// and that legacy/unknown labels (such as `important` or `newsletters`) resolve to a valid
/// active slug (never `newsletters` or `important`).
///
/// Returns `(final_slug, was_remapped_by_bulk_guard)`.
pub fn apply_bulk_guard(
    input: &RuleInput,
    proposed_category: &str,
    is_allowlisted: bool,
) -> (String, bool) {
    let canonical = normalize_category_slug(proposed_category).unwrap_or(CAT_NOTIFICATIONS);
    if canonical == CAT_NEEDS_REPLY && is_bulk_or_noreply(input) && !is_allowlisted {
        let remapped = infer_bulk_fallback_category(input);
        return (remapped.to_string(), true);
    }
    (canonical.to_string(), false)
}

/// Builds the privacy-safe model input text:
/// - Subject
/// - Sender domain ONLY (NEVER the full sender email address)
/// - Bulk flag (`is_bulk`)
/// - Whether user has replied in the thread (`has_user_sent_message`)
/// - Up to 1,200 characters of body excerpt
pub fn build_model_input(input: &RuleInput) -> String {
    let domain = extract_sender_domain(&input.from_address).unwrap_or_else(|| "unknown".to_string());
    let is_bulk = is_bulk_or_noreply(input);
    let body_truncated: String = input.body_excerpt.chars().take(MAX_MODEL_BODY_CHARS).collect();
    format!(
        "Subject: {}\nSender-Domain: {}\nBulk: {}\nUser-Replied: {}\n\n{}",
        input.subject.trim(),
        domain,
        is_bulk,
        input.has_user_sent_message,
        body_truncated
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input_with(from: &str, subject: &str) -> RuleInput {
        RuleInput {
            from_address: from.to_string(),
            subject: subject.to_string(),
            ..RuleInput::default()
        }
    }

    #[test]
    fn extract_domain_strips_local_part_and_display_name() {
        assert_eq!(
            extract_sender_domain("Alex Example <alex.person@acme.example>").as_deref(),
            Some("acme.example")
        );
        assert_eq!(
            extract_sender_domain("NO-REPLY@Sub.Swappa.COM").as_deref(),
            Some("sub.swappa.com")
        );
        assert_eq!(extract_sender_domain("not-an-email"), None);
    }

    #[test]
    fn noreply_detection_matches_compose_helper_and_daemons() {
        assert!(is_noreply_address("noreply@example.com"));
        assert!(is_noreply_address("no-reply@swappa.com"));
        assert!(is_noreply_address("security-noreply@linkedin.com"));
        assert!(is_noreply_address("do-not-reply@bank.example"));
        assert!(is_noreply_address("donotreply@service.example"));
        assert!(is_noreply_address("MAILER-DAEMON@mail.example"));
        assert!(!is_noreply_address("alex@example.com"));
        assert!(!is_noreply_address("reply-team@example.com"));
    }

    #[test]
    fn bulk_guard_detects_headers_case_insensitively() {
        let mut inp = input_with("alex@brand.example", "Quick question?");
        assert!(!is_bulk_or_noreply(&inp));

        inp.headers
            .insert("list-unsubscribe".to_string(), "<mailto:unsub@brand.example>".to_string());
        assert!(is_bulk_or_noreply(&inp));

        let mut inp2 = input_with("digest@group.example", "Weekly note");
        inp2.headers
            .insert("List-Id".to_string(), "<team.group.example>".to_string());
        assert!(is_bulk_or_noreply(&inp2));

        let mut inp3 = input_with("updates@svc.example", "Notice");
        inp3.headers
            .insert("PRECEDENCE".to_string(), "Bulk".to_string());
        assert!(is_bulk_or_noreply(&inp3));
    }

    #[test]
    fn precedence_gmail_spam_beats_correction_and_allowlist() {
        let mut inp = input_with("no-reply@swappa.com", "New comment on your listing");
        inp.label_ids = vec!["SPAM".to_string()];
        let correction = SenderRuleSpec {
            id: "c1".to_string(),
            account_id: None,
            sender_key: "no-reply@swappa.com".to_string(),
            subject_pattern: None,
            category_id: "cat-receipts".to_string(),
            source: "correction".to_string(),
        };
        let decision = evaluate_rules(&inp, &[correction]).unwrap();
        assert_eq!(decision.category, CAT_SPAM);
        assert_eq!(decision.source, ClassificationSource::GmailSpam);
    }

    #[test]
    fn precedence_user_correction_beats_rules_and_allowlist() {
        let inp = input_with("no-reply@swappa.com", "New comment on your listing");
        let correction = SenderRuleSpec {
            id: "c1".to_string(),
            account_id: None,
            sender_key: "no-reply@swappa.com".to_string(),
            subject_pattern: None,
            category_id: "cat-notifications".to_string(),
            source: "correction".to_string(),
        };
        let decision = evaluate_rules(&inp, &[correction]).unwrap();
        assert_eq!(decision.category, CAT_NOTIFICATIONS);
        assert_eq!(decision.source, ClassificationSource::SenderRule);
        assert_eq!(decision.matched_rule_id.as_deref(), Some("c1"));
    }

    #[test]
    fn swappa_allowlist_matches_buyer_comment_and_blocks_other_swappa() {
        let buyer_comment = input_with("no-reply@swappa.com", "New comment on your Swappa listing #1234");
        let dec1 = evaluate_rules(&buyer_comment, &[]).unwrap();
        assert_eq!(dec1.category, CAT_NEEDS_REPLY);
        assert_eq!(dec1.source, ClassificationSource::Allowlist);
        assert!(dec1.is_allowlisted);

        let other_swappa = input_with("no-reply@swappa.com", "Your Swappa listing is live");
        let dec2 = evaluate_rules(&other_swappa, &[]).unwrap();
        assert_eq!(dec2.category, CAT_NOTIFICATIONS);
        assert!(!dec2.is_allowlisted);

        let swappa_promo = input_with("no-reply@swappa.com", "Swappa Weekly Deals: 20% off phones");
        let dec3 = evaluate_rules(&swappa_promo, &[]).unwrap();
        assert_eq!(dec3.category, CAT_PROMOTIONS);
    }

    #[test]
    fn esignature_requests_allowlisted_but_completed_notices_go_to_notifications() {
        let req = input_with("dse@docusign.net", "Please DocuSign: Mutual NDA.pdf");
        let dec_req = evaluate_rules(&req, &[]).unwrap();
        assert_eq!(dec_req.category, CAT_NEEDS_REPLY);
        assert_eq!(dec_req.source, ClassificationSource::Allowlist);

        let completed = input_with("dse@docusign.net", "Completed: Please DocuSign: Mutual NDA.pdf");
        let dec_done = evaluate_rules(&completed, &[]).unwrap();
        assert_eq!(dec_done.category, CAT_NOTIFICATIONS);
        assert!(!dec_done.is_allowlisted);

        let signed = input_with("noreply@mail.hellosign.com", "Everyone has signed: Lease Agreement");
        let dec_signed = evaluate_rules(&signed, &[]).unwrap();
        assert_eq!(dec_signed.category, CAT_NOTIFICATIONS);

        let voided = input_with("echosign@adobesign.com", "Document voided: Contractor Agreement");
        let dec_void = evaluate_rules(&voided, &[]).unwrap();
        assert_eq!(dec_void.category, CAT_NOTIFICATIONS);
    }

    #[test]
    fn security_runs_before_receipts_and_shipping() {
        let fraud = input_with(
            "no-reply@cardbank.example",
            "Fraud Alert: Confirm this transaction of $489.00",
        );
        let dec = evaluate_rules(&fraud, &[]).unwrap();
        assert_eq!(dec.category, CAT_SECURITY);

        let linkedin_sec = input_with("security-noreply@linkedin.com", "New sign-in from Mac");
        assert_eq!(evaluate_rules(&linkedin_sec, &[]).unwrap().category, CAT_SECURITY);
    }

    #[test]
    fn robinhood_trading_alerts_go_to_notifications_and_card_statements_go_to_receipts() {
        let order = input_with("noreply@robinhood.com", "Your limit order to buy AAPL was executed");
        assert_eq!(evaluate_rules(&order, &[]).unwrap().category, CAT_NOTIFICATIONS);

        let canceled = input_with("noreply@robinhood.com", "Your order for NVDA was canceled");
        assert_eq!(evaluate_rules(&canceled, &[]).unwrap().category, CAT_NOTIFICATIONS);

        let card_stmt = input_with("noreply@robinhood.com", "Your Robinhood Gold Card statement is ready");
        assert_eq!(evaluate_rules(&card_stmt, &[]).unwrap().category, CAT_RECEIPTS);

        let card_pay = input_with("noreply@robinhood.com", "Autopay payment received for your card");
        assert_eq!(evaluate_rules(&card_pay, &[]).unwrap().category, CAT_RECEIPTS);
    }

    #[test]
    fn linkedin_routing_splits_social_security_and_editors_to_promotions() {
        let msg = input_with("messages-noreply@linkedin.com", "Jordan messaged you on LinkedIn");
        assert_eq!(evaluate_rules(&msg, &[]).unwrap().category, CAT_SOCIAL);

        let sec = input_with("security-noreply@linkedin.com", "We noticed a new sign-in");
        assert_eq!(evaluate_rules(&sec, &[]).unwrap().category, CAT_SECURITY);

        let ed = input_with("editors-noreply@linkedin.com", "LinkedIn News: Today's top stories");
        assert_eq!(evaluate_rules(&ed, &[]).unwrap().category, CAT_PROMOTIONS);
    }

    #[test]
    fn fallback_mode_remaps_newsletters_to_promotions_and_lists_to_forums() {
        let mut substack = input_with("weekly@substack.com", "Issue #42: Local-first apps");
        substack
            .headers
            .insert("List-Unsubscribe".to_string(), "<https://substack.com/u>".to_string());
        let sub_dec = evaluate_fallback_tab_rules(&substack, &[]).unwrap();
        assert_eq!(sub_dec.tab, CAT_PROMOTIONS);
        assert_eq!(sub_dec.sub_category, None);

        let mut list_mail = input_with("dev-list@rust-community.example", "[rust-dev] RFC draft");
        list_mail
            .headers
            .insert("List-Id".to_string(), "<rust-dev.rust-community.example>".to_string());
        list_mail
            .headers
            .insert("Precedence".to_string(), "list".to_string());
        let list_dec = evaluate_fallback_tab_rules(&list_mail, &[]).unwrap();
        assert_eq!(list_dec.tab, CAT_FORUMS);
        assert_eq!(list_dec.sub_category, None);

        let ggroup = input_with("team@googlegroups.com", "Monthly community meetup notes");
        let gg_dec = evaluate_fallback_tab_rules(&ggroup, &[]).unwrap();
        assert_eq!(gg_dec.tab, CAT_FORUMS);
    }

    #[test]
    fn multi_message_gmail_category_uses_latest_message_label() {
        let older = vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()];
        let newer = vec!["INBOX".to_string(), "CATEGORY_PERSONAL".to_string()];
        assert_eq!(
            resolve_gmail_category_from_messages(&[&older[..], &newer[..]]),
            Some(CAT_PRIMARY)
        );
        assert_eq!(
            resolve_gmail_category_for_input(Some(&newer), &older),
            Some(CAT_PRIMARY)
        );
        assert_eq!(
            resolve_gmail_category_for_input(Some(&["INBOX".to_string()]), &older),
            Some(CAT_UPDATES)
        );
    }

    #[test]
    fn needs_reply_flag_runs_across_tabs_with_bulk_guard_and_allowlist() {
        let human_q = input_with("alex@studio.example", "Thursday design review time?");
        let dec_q = evaluate_needs_reply(&human_q, &[], RuleEvalOptions::default());
        assert!(dec_q.needs_reply);
        assert_eq!(dec_q.source, Some(ClassificationSource::Rule));

        let human_thanks = RuleInput {
            from_address: "alex@studio.example".to_string(),
            subject: "Re: Design review".to_string(),
            body_excerpt: "Thanks, got it! No reply needed.".to_string(),
            ..RuleInput::default()
        };
        let dec_thanks = evaluate_needs_reply(&human_thanks, &[], RuleEvalOptions::default());
        assert!(!dec_thanks.needs_reply);

        let mut bulk_q = input_with("growth@saas.example", "Quick question for you?");
        bulk_q
            .headers
            .insert("List-Unsubscribe".to_string(), "<https://saas.example/u>".to_string());
        let dec_bulk = evaluate_needs_reply(&bulk_q, &[], RuleEvalOptions::default());
        assert!(!dec_bulk.needs_reply);
        assert_eq!(dec_bulk.source, Some(ClassificationSource::BulkGuard));

        let swappa = RuleInput {
            from_address: "no-reply@swappa.com".to_string(),
            subject: "New comment on your Swappa listing #99".to_string(),
            label_ids: vec!["CATEGORY_UPDATES".to_string()],
            ..RuleInput::default()
        };
        let dec_swappa = evaluate_needs_reply(&swappa, &[], RuleEvalOptions::default());
        assert!(dec_swappa.needs_reply);
        assert_eq!(dec_swappa.source, Some(ClassificationSource::Allowlist));
        assert!(dec_swappa.is_allowlisted);
    }

    #[test]
    fn receipts_excludes_promotions_and_gmail_promo_label() {
        let promo_sub = input_with("hello@store.example", "50% off annual subscription sale today!");
        let mut promo_sub = promo_sub;
        promo_sub
            .headers
            .insert("List-Unsubscribe".to_string(), "<https://store.example/unsub>".to_string());
        assert_eq!(evaluate_rules(&promo_sub, &[]).unwrap().category, CAT_PROMOTIONS);

        let mut gmail_promo = input_with("offers@brand.example", "Your membership renewal offer");
        gmail_promo.label_ids = vec!["CATEGORY_PROMOTIONS".to_string()];
        assert_eq!(evaluate_rules(&gmail_promo, &[]).unwrap().category, CAT_PROMOTIONS);
    }

    #[test]
    fn model_input_omits_full_sender_address_and_caps_body() {
        let inp = RuleInput {
            from_address: "Pat Person <pat.secret@partner.example>".to_string(),
            subject: "Quick sync Thursday?".to_string(),
            body_excerpt: "a".repeat(2_000),
            has_user_sent_message: true,
            ..RuleInput::default()
        };
        let rendered = build_model_input(&inp);
        assert!(!rendered.contains("pat.secret"));
        assert!(!rendered.contains("Pat Person"));
        assert!(rendered.contains("Sender-Domain: partner.example"));
        assert!(rendered.contains("Bulk: false"));
        assert!(rendered.contains("User-Replied: true"));
        let body_part = rendered.split("\n\n").nth(1).unwrap();
        assert_eq!(body_part.chars().count(), MAX_MODEL_BODY_CHARS);
    }

    #[test]
    fn human_message_remains_undecided_for_model() {
        let inp = input_with("morgan@colleague.example", "Are we still on for lunch Friday?");
        assert!(evaluate_rules(&inp, &[]).is_none());

        // Calendar Accepted reply from a human address IS decided as Notifications
        let cal = input_with("morgan@colleague.example", "Accepted: Lunch Friday @ Fri 12pm");
        assert_eq!(evaluate_rules(&cal, &[]).unwrap().category, CAT_NOTIFICATIONS);
    }
}
