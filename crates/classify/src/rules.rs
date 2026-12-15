//! Deterministic pre-model rule engine, relay allowlist, bulk guard, and privacy-safe
//! model input formatter.
//!
//! Precedence (EXACT order, first match wins):
//! 1. Gmail Spam (`SPAM` label) -> `spam` (`gmail_spam`)
//! 2. User correction (`SenderRuleSpec` with `source == "correction"`) -> rule's category (`sender_rule`)
//! 3. Relay allowlist (`SenderRuleSpec` with `source == "allowlist"`) -> rule's category (`allowlist`)
//! 4. Category rules (in strict order):
//!    a) Security & Account (`security`) — BEFORE Receipts & Shipping!
//!    b) Shipping & Deliveries (`shipping`)
//!    c) Receipts & Purchases (`receipts`) — excludes promos & trading alerts
//!    d) Social (`social`) — Reddit & LinkedIn (except security & editors)
//!    e) Trading alerts (`notifications`) — Robinhood/brokerage order alerts
//!    f) Newsletters vs Promotions vs Automated Notifications (`newsletters` / `promotions` / `notifications`)
//! 5. Bulk Guard (`is_bulk_or_noreply`): non-allowlisted bulk/no-reply can NEVER land in `needs-reply`
//! 6. Undecided human/ambiguous messages proceed to the AI model with sender domain + bulk flag.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::rule_config::{
    category_id_for_slug, default_relay_allowlist, normalize_category_slug,
    AMAZON_SHIPPING_SENDERS, BROKERAGE_DOMAINS, BULK_MARKETING_OUTREACH_PHRASES,
    BULK_PRECEDENCE_VALUES, CALENDAR_RSVP_PREFIXES, CARRIER_DOMAINS, CAT_NEEDS_REPLY,
    CAT_NEWSLETTERS, CAT_NOTIFICATIONS, CAT_PROMOTIONS, CAT_RECEIPTS, CAT_SECURITY, CAT_SHIPPING,
    CAT_SOCIAL, CAT_SPAM, EDITORIAL_NEWSLETTER_PHRASES, ESIGNATURE_DOMAINS,
    ESIGNATURE_NON_REQUEST_PHRASES, LINKEDIN_DOMAINS, LINKEDIN_NEWSLETTER_SENDERS,
    MEDIUM_DIGEST_HINTS, NEWSLETTER_PLATFORM_DOMAINS, NO_REPLY_LOCAL_TOKENS, OTHER_SOCIAL_DOMAINS,
    PROMO_SUBJECT_PHRASES, RECEIPT_SENDER_LOCAL_PREFIXES, RECEIPT_SUBJECT_PHRASES, REDDIT_DOMAINS,
    ROBINHOOD_RECEIPT_PHRASES, SECURITY_BODY_PHRASES, SECURITY_DOMAINS, SECURITY_EXACT_SENDERS,
    SECURITY_LOCAL_PREFIXES, SECURITY_SUBJECT_PHRASES, SHIPPING_SUBJECT_PHRASES,
    SYSTEM_NOTIFICATION_DOMAINS, SYSTEM_NOTIFICATION_SUBJECT_PHRASES, TRADING_ALERT_PHRASES,
    TRAVEL_DOMAINS, TRAVEL_DOMAIN_SUBJECT_HINTS, TRAVEL_SUBJECT_PHRASES, USPS_DOMAINS,
};

/// Maximum body excerpt characters sent to a classification model.
pub const MAX_MODEL_BODY_CHARS: usize = 1_200;

/// How a thread classification was decided (matches `threads.classification_source`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClassificationSource {
    GmailSpam,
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

/// Evaluates the deterministic pre-model rule engine.
///
/// Uses default relay allowlist entries automatically when `sender_rules` contains no
/// `"allowlist"` entries. Call [`evaluate_rules_with_options`] when passing an authoritative
/// DB `sender_rules` table so deleted default allowlist entries are not re-injected.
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

/// Evaluates the deterministic pre-model rule engine with explicit options.
pub fn evaluate_rules_with_options(
    input: &RuleInput,
    sender_rules: &[SenderRuleSpec],
    options: RuleEvalOptions,
) -> Option<RuleDecision> {
    let is_bulk = is_bulk_or_noreply(input);

    // 1. Gmail Spam (`SPAM` label) -> `spam` (no model call)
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

    // 2. User corrections (`source == "correction"`) -> rule's category (beats every rule & model except Gmail Spam)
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

    // 3. Relay allowlist (`source == "allowlist"`) -> narrow exception to bulk guard
    if let Some(allow_decision) = match_relay_allowlist(input, sender_rules, options) {
        return Some(allow_decision);
    }

    // Precompute normalized fields for category rules.
    let email = extract_email_address(&input.from_address);
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();
    let local = extract_local_part(&email).unwrap_or_default();
    let subject_lower = input.subject.trim().to_ascii_lowercase();
    let body_lower = input.body_excerpt.to_ascii_lowercase();
    let has_gmail_promo = input.has_label("CATEGORY_PROMOTIONS");
    let is_promo_subj = is_promo_subject(&subject_lower);

    // 4a. Security & Account — STRICTLY BEFORE Receipts & Shipping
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

    // 4b. Shipping & Deliveries (USPS/Informed Delivery, carriers, merchant shipping, travel)
    if let Some(reason) = match_shipping_rule(
        &email,
        &domain,
        &subject_lower,
        is_bulk,
        has_gmail_promo,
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

    // 4c. Receipts & Purchases (excludes promotions & trading order alerts)
    if let Some(reason) = match_receipts_rule(
        &domain,
        local,
        &subject_lower,
        is_bulk,
        has_gmail_promo,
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

    // 4d. Social (Reddit, LinkedIn except security & editors, other social networks)
    if let Some(reason) = match_social_rule(&email, &domain, &subject_lower, is_bulk) {
        return Some(RuleDecision::new(
            CAT_SOCIAL,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    // 4e. Trading alerts (Robinhood & brokerage order/execution alerts -> Notifications)
    if let Some(reason) = match_trading_alert_rule(&domain, &subject_lower, has_gmail_promo, is_promo_subj) {
        return Some(RuleDecision::new(
            CAT_NOTIFICATIONS,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    // 4f. Newsletters vs Promotions vs Automated Notifications (including calendar RSVPs)
    if let Some((cat, reason)) = match_newsletter_promo_notification_rule(
        input,
        &email,
        &domain,
        &subject_lower,
        is_bulk,
        has_gmail_promo,
        is_promo_subj,
    ) {
        return Some(RuleDecision::new(
            cat,
            ClassificationSource::Rule,
            reason,
            None,
            is_bulk,
            false,
        ));
    }

    // Undecided (human/ambiguous message) -> forward to AI model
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

fn match_newsletter_promo_notification_rule(
    input: &RuleInput,
    email: &str,
    domain: &str,
    subject_lower: &str,
    is_bulk: bool,
    has_gmail_promo: bool,
    is_promo_subj: bool,
) -> Option<(&'static str, &'static str)> {
    // Calendar RSVP replies ("Accepted:", "Declined:", "Tentative:", etc.) — even from human senders!
    if CALENDAR_RSVP_PREFIXES
        .iter()
        .any(|prefix| subject_lower.starts_with(prefix))
        || email == "calendar-notification@google.com"
    {
        return Some((CAT_NOTIFICATIONS, "notifications:calendar_rsvp"));
    }

    // LinkedIn editors / newsletters -> Newsletters
    if is_linkedin_newsletter(email, domain, subject_lower) {
        return Some((CAT_NEWSLETTERS, "newsletters:linkedin_editors"));
    }

    // Known newsletter platforms (Substack, beehiiv, Ghost, Buttondown, ConvertKit, etc.)
    if domain_in_list(domain, NEWSLETTER_PLATFORM_DOMAINS) {
        return Some((CAT_NEWSLETTERS, "newsletters:platform_domain"));
    }

    // Medium digests
    if domain_matches(domain, "medium.com")
        && (is_bulk || contains_any_phrase(subject_lower, MEDIUM_DIGEST_HINTS))
    {
        return Some((CAT_NEWSLETTERS, "newsletters:medium_digest"));
    }

    // E-signature non-request notices (completed/signed/declined/voided that did not match allowlist)
    if domain_in_list(domain, ESIGNATURE_DOMAINS) {
        return Some((CAT_NOTIFICATIONS, "notifications:esignature_status"));
    }

    // Non-allowlisted Swappa automated mail
    if domain_matches(domain, "swappa.com") && is_bulk {
        if has_gmail_promo || is_promo_subj {
            return Some((CAT_PROMOTIONS, "promotions:swappa_promo"));
        }
        return Some((CAT_NOTIFICATIONS, "notifications:swappa_other"));
    }

    // Only apply remaining bulk/automated routing when the message is bulk, no-reply,
    // or explicitly labeled CATEGORY_PROMOTIONS by Gmail.
    if !is_bulk && !has_gmail_promo {
        return None;
    }

    // Promotions: Gmail CATEGORY_PROMOTIONS or sale/marketing/survey/card-offer signals
    if has_gmail_promo || is_promo_subj {
        return Some((CAT_PROMOTIONS, "promotions:promo_signal"));
    }

    // Automated dev / CI / app / system notification domains
    if domain_in_list(domain, SYSTEM_NOTIFICATION_DOMAINS) {
        return Some((CAT_NOTIFICATIONS, "notifications:system_domain"));
    }

    // Automated non-editorial status/system notification subjects
    if contains_any_phrase(subject_lower, SYSTEM_NOTIFICATION_SUBJECT_PHRASES) {
        return Some((CAT_NOTIFICATIONS, "notifications:status_subject"));
    }

    // Bulk marketing/cold-outreach/survey signals (including reply-worthy-looking bulk mail)
    if contains_any_phrase(subject_lower, BULK_MARKETING_OUTREACH_PHRASES) {
        return Some((CAT_PROMOTIONS, "promotions:bulk_outreach"));
    }

    // Editorial / digest bulk mail -> Newsletters
    if contains_any_phrase(subject_lower, EDITORIAL_NEWSLETTER_PHRASES) {
        return Some((CAT_NEWSLETTERS, "newsletters:editorial_subject"));
    }

    let has_list_headers = input
        .header("List-Unsubscribe")
        .is_some_and(|v| !v.trim().is_empty())
        || input.header("List-Id").is_some_and(|v| !v.trim().is_empty());

    // Pure no-reply without list headers and without promo/editorial signals -> Notifications
    if is_noreply_address(&input.from_address) && !has_list_headers {
        return Some((CAT_NOTIFICATIONS, "notifications:generic_noreply"));
    }

    // Remaining mailing-list bulk mail (List-Id / List-Unsubscribe) without promo/status signals -> Newsletters
    if has_list_headers {
        return Some((CAT_NEWSLETTERS, "newsletters:bulk_list"));
    }

    // Remaining `Precedence: bulk|list|junk` mail -> Notifications
    Some((CAT_NOTIFICATIONS, "notifications:generic_bulk"))
}

/// Infers the best non-`needs-reply` category for a bulk/no-reply message caught by the Bulk Guard.
pub fn infer_bulk_fallback_category(input: &RuleInput) -> &'static str {
    let subject_lower = input.subject.to_ascii_lowercase();
    let domain = extract_sender_domain(&input.from_address).unwrap_or_default();

    if input.has_label("CATEGORY_PROMOTIONS")
        || is_promo_subject(&subject_lower)
        || contains_any_phrase(&subject_lower, BULK_MARKETING_OUTREACH_PHRASES)
    {
        return CAT_PROMOTIONS;
    }
    if domain_in_list(&domain, NEWSLETTER_PLATFORM_DOMAINS)
        || contains_any_phrase(&subject_lower, EDITORIAL_NEWSLETTER_PHRASES)
    {
        return CAT_NEWSLETTERS;
    }
    CAT_NOTIFICATIONS
}

/// Applies the deterministic Bulk Guard to a model's proposed label.
///
/// Guarantees that a non-allowlisted bulk or no-reply message can NEVER land in `needs-reply`,
/// and that legacy/unknown labels (such as `important`) resolve to a valid 9-category slug
/// (falling back to `notifications`).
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
    fn linkedin_routing_splits_social_security_and_editors() {
        let msg = input_with("messages-noreply@linkedin.com", "Jordan messaged you on LinkedIn");
        assert_eq!(evaluate_rules(&msg, &[]).unwrap().category, CAT_SOCIAL);

        let sec = input_with("security-noreply@linkedin.com", "We noticed a new sign-in");
        assert_eq!(evaluate_rules(&sec, &[]).unwrap().category, CAT_SECURITY);

        let ed = input_with("editors-noreply@linkedin.com", "LinkedIn News: Today's top stories");
        assert_eq!(evaluate_rules(&ed, &[]).unwrap().category, CAT_NEWSLETTERS);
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
