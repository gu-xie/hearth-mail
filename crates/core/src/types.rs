use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{HearthError, Result};

/// Built-in category IDs and slugs (schema v4).
pub const NEEDS_REPLY_CATEGORY_ID: &str = "cat-needs-reply";
pub const NEEDS_REPLY_CATEGORY_SLUG: &str = "needs-reply";
pub const RECEIPTS_CATEGORY_ID: &str = "cat-receipts";
pub const RECEIPTS_CATEGORY_SLUG: &str = "receipts";
pub const SHIPPING_CATEGORY_ID: &str = "cat-shipping";
pub const SHIPPING_CATEGORY_SLUG: &str = "shipping";
pub const SECURITY_CATEGORY_ID: &str = "cat-security";
pub const SECURITY_CATEGORY_SLUG: &str = "security";
pub const NEWSLETTERS_CATEGORY_ID: &str = "cat-newsletters";
pub const NEWSLETTERS_CATEGORY_SLUG: &str = "newsletters";
pub const PROMOTIONS_CATEGORY_ID: &str = "cat-promotions";
pub const PROMOTIONS_CATEGORY_SLUG: &str = "promotions";
pub const SOCIAL_CATEGORY_ID: &str = "cat-social";
pub const SOCIAL_CATEGORY_SLUG: &str = "social";
pub const NOTIFICATIONS_CATEGORY_ID: &str = "cat-notifications";
pub const NOTIFICATIONS_CATEGORY_SLUG: &str = "notifications";
/// Built-in category ID for quarantined spam threads (Gmail `SPAM` or AI-classified spam).
pub const SPAM_CATEGORY_ID: &str = "cat-spam";
/// Built-in category slug for quarantined spam threads.
pub const SPAM_CATEGORY_SLUG: &str = "spam";
/// Legacy hidden category ID retained for historical FK safety.
pub const IMPORTANT_CATEGORY_ID: &str = "cat-important";
/// Legacy hidden category slug retained for historical FK safety.
pub const IMPORTANT_CATEGORY_SLUG: &str = "important";
/// Gmail system label ID for spam threads.
pub const GMAIL_SPAM_LABEL: &str = "SPAM";

/// Provenance values stored in `threads.classification_source`.
pub const CLASSIFICATION_SOURCE_MANUAL: &str = "manual";
pub const CLASSIFICATION_SOURCE_SENDER_RULE: &str = "sender_rule";
pub const CLASSIFICATION_SOURCE_ALLOWLIST: &str = "allowlist";
pub const CLASSIFICATION_SOURCE_RULE: &str = "rule";
pub const CLASSIFICATION_SOURCE_MODEL: &str = "model";
pub const CLASSIFICATION_SOURCE_GMAIL_SPAM: &str = "gmail_spam";
pub const CLASSIFICATION_SOURCE_FALLBACK: &str = "fallback";

/// Returns `true` when `value` refers to the built-in Spam category (`cat-spam` or `spam`).
pub fn is_spam_category_ref(value: &str) -> bool {
    let normalized = value.trim().to_ascii_lowercase();
    normalized == SPAM_CATEGORY_ID || normalized == SPAM_CATEGORY_SLUG
}

/// Normalizes a sender key (exact email address or domain) to trimmed lowercase.
pub fn normalize_sender_key(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_ascii_lowercase();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Extracts the lowercased domain portion of an email address (after `@`).
pub fn extract_email_domain(email: &str) -> Option<&str> {
    let (_, domain) = email.trim().rsplit_once('@')?;
    let domain = domain.trim().trim_end_matches('>');
    if domain.is_empty() {
        None
    } else {
        Some(domain)
    }
}

/// Returns `true` when `sender_email` matches `sender_key`:
/// - Exact lowercased email match when `sender_key` contains `@`.
/// - Exact domain or subdomain (`*.domain`) match when `sender_key` is a domain.
pub fn matches_sender_key(sender_email: &str, sender_key: &str) -> bool {
    let Some(email) = normalize_sender_key(sender_email) else {
        return false;
    };
    let Some(key) = normalize_sender_key(sender_key) else {
        return false;
    };
    if key.contains('@') {
        email == key
    } else {
        let Some(domain) = extract_email_domain(&email) else {
            return false;
        };
        domain == key || domain.ends_with(&format!(".{key}"))
    }
}

/// Evaluates a `|`-separated case-insensitive phrase pattern against `subject`.
///
/// - `None` or empty pattern matches any subject.
/// - Tokens prefixed with `!` are exclusions: if any excluded phrase appears, returns `false`.
/// - Remaining tokens are positive phrases: if any are present, at least one must appear.
pub fn matches_subject_pattern(subject: &str, pattern: Option<&str>) -> bool {
    let Some(raw) = pattern.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let subject_lower = subject.to_ascii_lowercase();
    let mut has_positive = false;
    let mut matched_positive = false;

    for token in raw.split('|') {
        let token = token.trim();
        if token.is_empty() {
            continue;
        }
        if let Some(excluded) = token.strip_prefix('!') {
            let excluded = excluded.trim().to_ascii_lowercase();
            if !excluded.is_empty() && subject_lower.contains(&excluded) {
                return false;
            }
        } else {
            has_positive = true;
            let phrase = token.to_ascii_lowercase();
            if subject_lower.contains(&phrase) {
                matched_positive = true;
            }
        }
    }

    if has_positive {
        matched_positive
    } else {
        true
    }
}

/// Supported mail backend kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MailProviderKind {
    Gmail,
    Outlook,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmailAddress {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub provider: MailProviderKind,
    pub email: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    /// Gmail historyId or Microsoft Graph deltaLink.
    pub sync_cursor: Option<String>,
    pub last_sync_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LabelKind {
    System,
    User,
    Category,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Label {
    pub id: String,
    pub account_id: String,
    pub provider_label_id: String,
    pub name: String,
    pub kind: LabelKind,
    pub color: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Split-inbox category shared across all classifier providers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Category {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: Option<String>,
    pub sort_order: i32,
    pub is_system: bool,
    #[serde(default)]
    pub is_hidden: bool,
    pub color: Option<String>,
    pub icon: Option<String>,
}

/// Origin of a `sender_rules` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SenderRuleSource {
    Correction,
    Allowlist,
}

impl SenderRuleSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Correction => "correction",
            Self::Allowlist => "allowlist",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "correction" => Some(Self::Correction),
            "allowlist" => Some(Self::Allowlist),
            _ => None,
        }
    }
}

/// Per-sender classification override or relay allowlist entry stored in `sender_rules`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SenderRule {
    pub id: String,
    pub account_id: Option<String>,
    pub sender_key: String,
    pub subject_pattern: Option<String>,
    pub category_id: String,
    pub source: SenderRuleSource,
    pub hit_count: u64,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
}

/// Input payload for creating or replacing a `sender_rules` entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertSenderRule {
    pub account_id: Option<String>,
    pub sender_key: String,
    pub subject_pattern: Option<String>,
    pub category_id: String,
    pub source: SenderRuleSource,
}

/// Result of upserting a `sender_rules` entry, including any prior rule replaced for undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertSenderRuleOutcome {
    pub rule: SenderRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced_rule: Option<SenderRule>,
}

/// Per-sender notification bundling preference stored in `sender_bundle_prefs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SenderBundlePref {
    pub sender_key: String,
    pub display_name: Option<String>,
    pub enabled: bool,
    pub updated_at: i64,
}

/// Prior state of a sibling inbox thread re-filed by a learned sender rule (used for undo).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingThreadSnapshot {
    pub thread_id: String,
    pub previous_category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_classification_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_ai_provider_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Thread {
    pub id: String,
    pub account_id: String,
    pub provider_thread_id: String,
    pub subject: String,
    pub snippet: String,
    pub participants: Vec<EmailAddress>,
    pub category_id: Option<String>,
    pub is_unread: bool,
    pub is_starred: bool,
    pub is_archived: bool,
    pub is_trashed: bool,
    pub snoozed_until: Option<DateTime<Utc>>,
    pub last_message_at: DateTime<Utc>,
    pub message_count: u32,
    pub label_ids: Vec<String>,
    pub ai_confidence: Option<f64>,
    pub ai_provider_id: Option<String>,
    #[serde(default)]
    pub classification_source: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub thread_id: String,
    pub account_id: String,
    pub provider_message_id: String,
    pub from_addr: EmailAddress,
    pub to_addrs: Vec<EmailAddress>,
    pub cc_addrs: Vec<EmailAddress>,
    pub bcc_addrs: Vec<EmailAddress>,
    pub subject: String,
    pub snippet: String,
    pub body_text: Option<String>,
    pub body_html: Option<String>,
    pub sent_at: DateTime<Utc>,
    pub is_unread: bool,
    pub is_draft: bool,
    pub has_attachments: bool,
    pub headers_json: Option<Value>,
    pub label_ids: Vec<String>,
    pub created_at: DateTime<Utc>,
}

/// Non-sending mutations permitted in `op_queue`.
///
/// HARD RULE #1: Sending email MUST NEVER be represented as a queued background operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpKind {
    Archive,
    Unarchive,
    MarkRead,
    MarkUnread,
    Star,
    Unstar,
    Trash,
    Untrash,
    ApplyLabel,
    RemoveLabel,
    MoveCategory,
    Snooze,
    Unsnooze,
    MarkSpam,
    UnmarkSpam,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpStatus {
    Pending,
    InFlight,
    Succeeded,
    Failed,
    Undone,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Operation {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub message_id: Option<String>,
    pub kind: OpKind,
    pub payload_json: Option<Value>,
    pub status: OpStatus,
    pub attempts: u32,
    pub max_attempts: u32,
    pub last_error: Option<String>,
    pub undo_of_op_id: Option<String>,
    pub available_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Explicit, non-queueable email send payload.
///
/// HARD RULE #1: Can only be constructed when the user explicitly pressed Send in the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserInitiatedSend {
    pub account_id: String,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to_message_id: Option<String>,
    pub thread_id: Option<String>,
    /// Must be `true` from an explicit UI Send button click.
    user_confirmed_send: bool,
}

impl UserInitiatedSend {
    #[allow(clippy::too_many_arguments)]
    pub fn from_explicit_user_action(
        account_id: String,
        to: Vec<EmailAddress>,
        cc: Vec<EmailAddress>,
        bcc: Vec<EmailAddress>,
        subject: String,
        body_text: String,
        body_html: Option<String>,
        in_reply_to_message_id: Option<String>,
        thread_id: Option<String>,
        user_confirmed_send: bool,
    ) -> Result<Self> {
        if !user_confirmed_send {
            return Err(HearthError::ExplicitSendConfirmationRequired);
        }
        Ok(Self {
            account_id,
            to,
            cc,
            bcc,
            subject,
            body_text,
            body_html,
            in_reply_to_message_id,
            thread_id,
            user_confirmed_send: true,
        })
    }

    pub fn is_user_confirmed(&self) -> bool {
        self.user_confirmed_send
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendResult {
    pub provider_message_id: String,
    pub provider_thread_id: String,
    pub sent_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncResult {
    pub account_id: String,
    pub new_sync_cursor: Option<String>,
    pub threads_upserted: usize,
    pub messages_upserted: usize,
    pub synced_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FetchedThread {
    pub thread: Thread,
    pub messages: Vec<Message>,
    pub labels: Vec<Label>,
}

/// Jev / Clef decision task types.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionTaskKind {
    Choice,
    Score,
    YesNo,
}

/// Jev-compatible classification request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionRequest {
    pub request_id: String,
    pub task: DecisionTaskKind,
    pub question: String,
    pub input_text: String,
    /// Fixed label list shared by all classifier providers.
    pub labels: Vec<String>,
    pub context: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LabelScore {
    pub label: String,
    pub probability: f64,
}

/// Jev-compatible classification response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionResponse {
    pub request_id: String,
    pub provider_id: String,
    pub model: String,
    pub label: Option<String>,
    pub confidence: f64,
    pub scores: Vec<LabelScore>,
    pub raw_score: Option<f64>,
    pub latency_ms: u64,
    pub leaves_device: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Healthy,
    Degraded,
    Unavailable,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderHealth {
    pub provider_id: String,
    pub status: HealthStatus,
    pub latency_ms: Option<u64>,
    pub message: Option<String>,
    pub checked_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftTone {
    Concise,
    Warm,
    Formal,
    Direct,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftReplyMode {
    #[default]
    Reply,
    #[serde(alias = "replyAll")]
    ReplyAll,
    Forward,
    Compose,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftSuggestionKind {
    #[default]
    Manual,
    InitialGhost,
    ContinuationGhost,
}

fn deserialize_reply_mode_default<'de, D>(
    deserializer: D,
) -> std::result::Result<DraftReplyMode, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<DraftReplyMode>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_vec_string_default<'de, D>(
    deserializer: D,
) -> std::result::Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<String>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftRequest {
    pub request_id: String,
    pub account_id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub thread_context: Option<String>,
    #[serde(default)]
    pub tone: Option<DraftTone>,
    #[serde(default, deserialize_with = "deserialize_reply_mode_default")]
    pub reply_mode: DraftReplyMode,
    #[serde(default, deserialize_with = "deserialize_vec_string_default")]
    pub to: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_vec_string_default")]
    pub cc: Vec<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub self_address: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub suggestion_kind: Option<DraftSuggestionKind>,
    #[serde(default)]
    pub typed_prefix: Option<String>,
}

/// Draft suggestion returned by a `DraftProvider`.
///
/// HARD RULE #1: Drafting only generates text; it never sends email.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftResponse {
    pub request_id: String,
    pub provider_id: String,
    pub model: String,
    pub subject_suggestion: Option<String>,
    pub body_text: String,
    pub latency_ms: u64,
    pub leaves_device: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkLogPurpose {
    MailSync,
    MailMutation,
    MailSend,
    #[serde(rename = "oauth")]
    OAuth,
    Classify,
    Draft,
    ExternalApproved,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkLogEntry {
    pub id: String,
    pub purpose: NetworkLogPurpose,
    pub provider_id: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub status_code: Option<u16>,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    pub duration_ms: u64,
    pub user_approved: bool,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivacyScope {
    OnThisMac,
    OnYourNetwork,
    ExternalHost,
}

/// Privacy badge strictly computed from the endpoint URL (never user-chosen).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivacyBadge {
    pub scope: PrivacyScope,
    pub host: String,
    /// Exact user-facing badge label:
    /// - "Stays on this Mac"
    /// - "Stays on your network"
    /// - "Sends email text to <host>"
    pub label: String,
    pub leaves_device: bool,
    pub is_cloud: bool,
}
