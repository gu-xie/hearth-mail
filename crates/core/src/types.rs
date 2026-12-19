use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{HearthError, Result};

/// Built-in category IDs and slugs (schema v6 simple labels).
pub const PRIMARY_CATEGORY_ID: &str = "cat-primary";
pub const PRIMARY_CATEGORY_SLUG: &str = "primary";
pub const NEEDS_REPLY_CATEGORY_ID: &str = "cat-needs-reply";
pub const NEEDS_REPLY_CATEGORY_SLUG: &str = "needs-reply";
pub const SOCIAL_CATEGORY_ID: &str = "cat-social";
pub const SOCIAL_CATEGORY_SLUG: &str = "social";
pub const PROMOTIONS_CATEGORY_ID: &str = "cat-promotions";
pub const PROMOTIONS_CATEGORY_SLUG: &str = "promotions";
pub const UPDATES_CATEGORY_ID: &str = "cat-updates";
pub const UPDATES_CATEGORY_SLUG: &str = "updates";
pub const FORUMS_CATEGORY_ID: &str = "cat-forums";
pub const FORUMS_CATEGORY_SLUG: &str = "forums";
/// Updates sub-labels (only valid inside `updates`).
pub const RECEIPTS_CATEGORY_ID: &str = "cat-receipts";
pub const RECEIPTS_CATEGORY_SLUG: &str = "receipts";
pub const SHIPPING_CATEGORY_ID: &str = "cat-shipping";
pub const SHIPPING_CATEGORY_SLUG: &str = "shipping";
pub const SECURITY_CATEGORY_ID: &str = "cat-security";
pub const SECURITY_CATEGORY_SLUG: &str = "security";
pub const NOTIFICATIONS_CATEGORY_ID: &str = "cat-notifications";
pub const NOTIFICATIONS_CATEGORY_SLUG: &str = "notifications";
/// Built-in category ID for quarantined spam threads (Gmail `SPAM` or AI-classified spam).
pub const SPAM_CATEGORY_ID: &str = "cat-spam";
/// Built-in category slug for quarantined spam threads.
pub const SPAM_CATEGORY_SLUG: &str = "spam";
/// Legacy hidden category IDs retained for historical FK safety.
pub const IMPORTANT_CATEGORY_ID: &str = "cat-important";
pub const IMPORTANT_CATEGORY_SLUG: &str = "important";
pub const NEWSLETTERS_CATEGORY_ID: &str = "cat-newsletters";
pub const NEWSLETTERS_CATEGORY_SLUG: &str = "newsletters";

/// Canonical slugs for the 5 top-level inbox tabs.
pub const TOP_LEVEL_TAB_SLUGS: &[&str] = &[
    PRIMARY_CATEGORY_SLUG,
    SOCIAL_CATEGORY_SLUG,
    PROMOTIONS_CATEGORY_SLUG,
    UPDATES_CATEGORY_SLUG,
    FORUMS_CATEGORY_SLUG,
];

/// Canonical slugs for the 4 Updates sub-labels (no sub-labels exist outside Updates).
pub const UPDATES_SUB_CATEGORY_SLUGS: &[&str] = &[
    RECEIPTS_CATEGORY_SLUG,
    SHIPPING_CATEGORY_SLUG,
    SECURITY_CATEGORY_SLUG,
    NOTIFICATIONS_CATEGORY_SLUG,
];

/// Gmail system label IDs for spam and inbox categories.
pub const GMAIL_SPAM_LABEL: &str = "SPAM";
pub const GMAIL_CATEGORY_PERSONAL: &str = "CATEGORY_PERSONAL";
pub const GMAIL_CATEGORY_SOCIAL: &str = "CATEGORY_SOCIAL";
pub const GMAIL_CATEGORY_PROMOTIONS: &str = "CATEGORY_PROMOTIONS";
pub const GMAIL_CATEGORY_UPDATES: &str = "CATEGORY_UPDATES";
pub const GMAIL_CATEGORY_FORUMS: &str = "CATEGORY_FORUMS";
pub const GMAIL_CATEGORY_LABELS: &[&str] = &[
    GMAIL_CATEGORY_PERSONAL,
    GMAIL_CATEGORY_SOCIAL,
    GMAIL_CATEGORY_PROMOTIONS,
    GMAIL_CATEGORY_UPDATES,
    GMAIL_CATEGORY_FORUMS,
];

/// Provenance values stored in `threads.classification_source`,
/// `threads.sub_classification_source`, and `threads.needs_reply_source`.
pub const CLASSIFICATION_SOURCE_MANUAL: &str = "manual";
pub const CLASSIFICATION_SOURCE_GMAIL_CATEGORY: &str = "gmail_category";
pub const CLASSIFICATION_SOURCE_SENDER_RULE: &str = "sender_rule";
pub const CLASSIFICATION_SOURCE_RULE: &str = "rule";
pub const CLASSIFICATION_SOURCE_BULK_GUARD: &str = "bulk_guard";
pub const CLASSIFICATION_SOURCE_MODEL: &str = "model";
pub const CLASSIFICATION_SOURCE_GMAIL_SPAM: &str = "gmail_spam";
pub const CLASSIFICATION_SOURCE_FALLBACK: &str = "fallback";
/// Auto-cleared `needs_reply` provenance after the user replies (in-app or synced).
/// Intentionally distinct from `manual` so a newer incoming reply can re-flag the thread.
pub const CLASSIFICATION_SOURCE_REPLIED: &str = "replied";

/// Returns `true` when `value` refers to the built-in Spam category (`cat-spam` or `spam`).
pub fn is_spam_category_ref(value: &str) -> bool {
    let normalized = value.trim().to_ascii_lowercase();
    normalized == SPAM_CATEGORY_ID || normalized == SPAM_CATEGORY_SLUG
}

/// Returns `true` when `value` refers to the cross-category Needs Reply view (`cat-needs-reply` or `needs-reply`).
pub fn is_needs_reply_category_ref(value: &str) -> bool {
    let normalized = value.trim().to_ascii_lowercase();
    normalized == NEEDS_REPLY_CATEGORY_ID || normalized == NEEDS_REPLY_CATEGORY_SLUG
}

/// Returns `true` when `value` refers to one of the 5 top-level inbox tabs
/// (`primary`, `social`, `promotions`, `updates`, `forums`, with or without `cat-` prefix).
pub fn is_top_level_tab_ref(value: &str) -> bool {
    let normalized = value.trim().to_ascii_lowercase();
    let slug = normalized.strip_prefix("cat-").unwrap_or(&normalized);
    TOP_LEVEL_TAB_SLUGS.contains(&slug)
}

/// Returns `true` when `value` refers to one of the 4 Updates sub-labels
/// (`receipts`, `shipping`, `security`, `notifications`, with or without `cat-` prefix).
pub fn is_updates_sub_category_ref(value: &str) -> bool {
    let normalized = value.trim().to_ascii_lowercase();
    let slug = normalized.strip_prefix("cat-").unwrap_or(&normalized);
    UPDATES_SUB_CATEGORY_SLUGS.contains(&slug)
}

/// Maps a canonical Gmail `CATEGORY_*` provider label ID to its Hearth top-level category ID.
pub fn gmail_category_label_to_category_id(provider_label_id: &str) -> Option<&'static str> {
    match provider_label_id.trim().to_ascii_uppercase().as_str() {
        GMAIL_CATEGORY_PERSONAL => Some(PRIMARY_CATEGORY_ID),
        GMAIL_CATEGORY_SOCIAL => Some(SOCIAL_CATEGORY_ID),
        GMAIL_CATEGORY_PROMOTIONS => Some(PROMOTIONS_CATEGORY_ID),
        GMAIL_CATEGORY_UPDATES => Some(UPDATES_CATEGORY_ID),
        GMAIL_CATEGORY_FORUMS => Some(FORUMS_CATEGORY_ID),
        _ => None,
    }
}

/// Maps a canonical Gmail `CATEGORY_*` provider label ID to its Hearth top-level category slug.
pub fn gmail_category_label_to_slug(provider_label_id: &str) -> Option<&'static str> {
    match provider_label_id.trim().to_ascii_uppercase().as_str() {
        GMAIL_CATEGORY_PERSONAL => Some(PRIMARY_CATEGORY_SLUG),
        GMAIL_CATEGORY_SOCIAL => Some(SOCIAL_CATEGORY_SLUG),
        GMAIL_CATEGORY_PROMOTIONS => Some(PROMOTIONS_CATEGORY_SLUG),
        GMAIL_CATEGORY_UPDATES => Some(UPDATES_CATEGORY_SLUG),
        GMAIL_CATEGORY_FORUMS => Some(FORUMS_CATEGORY_SLUG),
        _ => None,
    }
}

/// Picks the canonical Hearth top-level category ID (`cat-primary`, etc.) from a thread's
/// messages by selecting the chronologically latest message that carries a Gmail `CATEGORY_*`
/// label (ties broken by later index in `messages`).
pub fn resolve_latest_gmail_category_from_messages(messages: &[Message]) -> Option<&'static str> {
    let mut best: Option<(DateTime<Utc>, usize, &'static str)> = None;
    for (idx, msg) in messages.iter().enumerate() {
        if let Some(cat_id) = msg
            .label_ids
            .iter()
            .find_map(|lbl| gmail_category_label_to_category_id(lbl))
        {
            let replace = match best {
                None => true,
                Some((best_ts, best_idx, _)) => {
                    msg.sent_at > best_ts || (msg.sent_at == best_ts && idx > best_idx)
                }
            };
            if replace {
                best = Some((msg.sent_at, idx, cat_id));
            }
        }
    }
    best.map(|(_, _, cat_id)| cat_id)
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
    Imap,
}

impl MailProviderKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Gmail => "gmail",
            Self::Outlook => "outlook",
            Self::Imap => "imap",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "gmail" => Some(Self::Gmail),
            "outlook" => Some(Self::Outlook),
            "imap" => Some(Self::Imap),
            _ => None,
        }
    }
}

/// Supported IMAP/SMTP onboarding presets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImapPreset {
    Gmail,
    GoogleWorkspace,
    Icloud,
    Fastmail,
    Yahoo,
    Other,
}

impl ImapPreset {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Gmail => "gmail",
            Self::GoogleWorkspace => "google_workspace",
            Self::Icloud => "icloud",
            Self::Fastmail => "fastmail",
            Self::Yahoo => "yahoo",
            Self::Other => "other",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "gmail" => Some(Self::Gmail),
            "google_workspace" => Some(Self::GoogleWorkspace),
            "icloud" => Some(Self::Icloud),
            "fastmail" => Some(Self::Fastmail),
            "yahoo" => Some(Self::Yahoo),
            "other" => Some(Self::Other),
            _ => None,
        }
    }

    /// Returns `true` for Gmail and Google Workspace accounts (which share Gmail IMAP/SMTP hosts
    /// and `X-GM-THRID` / `X-GM-LABELS` extensions).
    pub fn is_google(&self) -> bool {
        matches!(self, Self::Gmail | Self::GoogleWorkspace)
    }
}

/// Mandatory TLS transport mode for IMAP and SMTP connections.
///
/// Plain-text connections are intentionally unsupported.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImapTlsMode {
    /// Implicit TLS (e.g. IMAP 993, SMTP 465).
    Tls,
    /// Explicit STARTTLS upgrade (e.g. IMAP 143, SMTP 587).
    #[serde(rename = "starttls")]
    StartTls,
}

impl ImapTlsMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Tls => "tls",
            Self::StartTls => "starttls",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "tls" => Some(Self::Tls),
            "starttls" => Some(Self::StartTls),
            _ => None,
        }
    }
}

/// Default IMAP/SMTP endpoints for a built-in provider preset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapPresetDefaults {
    pub preset: ImapPreset,
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_tls_mode: ImapTlsMode,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_tls_mode: ImapTlsMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smtp_fallback_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smtp_fallback_tls_mode: Option<ImapTlsMode>,
}

/// Returns the authoritative host/port/TLS defaults for a built-in IMAP preset, or `None` for
/// [`ImapPreset::Other`].
pub fn imap_preset_defaults(preset: ImapPreset) -> Option<ImapPresetDefaults> {
    match preset {
        ImapPreset::Gmail | ImapPreset::GoogleWorkspace => Some(ImapPresetDefaults {
            preset,
            imap_host: "imap.gmail.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.gmail.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: ImapTlsMode::Tls,
            smtp_fallback_port: Some(587),
            smtp_fallback_tls_mode: Some(ImapTlsMode::StartTls),
        }),
        ImapPreset::Icloud => Some(ImapPresetDefaults {
            preset,
            imap_host: "imap.mail.me.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.mail.me.com".to_string(),
            smtp_port: 587,
            smtp_tls_mode: ImapTlsMode::StartTls,
            smtp_fallback_port: None,
            smtp_fallback_tls_mode: None,
        }),
        ImapPreset::Fastmail => Some(ImapPresetDefaults {
            preset,
            imap_host: "imap.fastmail.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.fastmail.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: ImapTlsMode::Tls,
            smtp_fallback_port: Some(587),
            smtp_fallback_tls_mode: Some(ImapTlsMode::StartTls),
        }),
        ImapPreset::Yahoo => Some(ImapPresetDefaults {
            preset,
            imap_host: "imap.mail.yahoo.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.mail.yahoo.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: ImapTlsMode::Tls,
            smtp_fallback_port: Some(587),
            smtp_fallback_tls_mode: Some(ImapTlsMode::StartTls),
        }),
        ImapPreset::Other => None,
    }
}

/// Lists defaults for all built-in IMAP provider presets.
pub fn all_imap_presets() -> Vec<ImapPresetDefaults> {
    [
        ImapPreset::Gmail,
        ImapPreset::GoogleWorkspace,
        ImapPreset::Icloud,
        ImapPreset::Fastmail,
        ImapPreset::Yahoo,
    ]
    .into_iter()
    .filter_map(imap_preset_defaults)
    .collect()
}

/// Non-secret IMAP/SMTP connection settings and auth-circuit-breaker metadata stored in SQLite.
///
/// HARD RULE #2: NEVER contains the app password (stored exclusively in `SecretStore` under
/// `hearth.imap.<account_id>.password`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapAccountConfig {
    pub account_id: String,
    pub preset: ImapPreset,
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_tls_mode: ImapTlsMode,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_tls_mode: ImapTlsMode,
    pub username: String,
    #[serde(default)]
    pub reconnect_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconnect_reason: Option<String>,
    #[serde(default)]
    pub failed_auth_timestamps: Vec<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// Connection parameters supplied by the user during IMAP connection testing or account setup.
///
/// Implements a custom `Debug` that redacts `app_password` so credentials can never leak into
/// debug logs or crash output.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapConnectionParams {
    pub preset: ImapPreset,
    pub email: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    pub app_password: String,
    #[serde(default)]
    pub imap_host: Option<String>,
    #[serde(default)]
    pub imap_port: Option<u16>,
    #[serde(default)]
    pub imap_tls_mode: Option<ImapTlsMode>,
    #[serde(default)]
    pub smtp_host: Option<String>,
    #[serde(default)]
    pub smtp_port: Option<u16>,
    #[serde(default)]
    pub smtp_tls_mode: Option<ImapTlsMode>,
}

impl std::fmt::Debug for ImapConnectionParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImapConnectionParams")
            .field("preset", &self.preset)
            .field("email", &self.email)
            .field("username", &self.username)
            .field("display_name", &self.display_name)
            .field("app_password", &"[REDACTED]")
            .field("imap_host", &self.imap_host)
            .field("imap_port", &self.imap_port)
            .field("imap_tls_mode", &self.imap_tls_mode)
            .field("smtp_host", &self.smtp_host)
            .field("smtp_port", &self.smtp_port)
            .field("smtp_tls_mode", &self.smtp_tls_mode)
            .finish()
    }
}

/// Individual validation steps executed by `test_imap_connection`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImapTestStep {
    ImapConnect,
    ImapAuth,
    ImapFolders,
    SmtpConnect,
    SmtpAuth,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapTestStepResult {
    pub step: ImapTestStep,
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Special-use mailbox names discovered via RFC 6154 LIST or Gmail folder names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapDiscoveredFolders {
    pub inbox: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub junk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_mail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drafts: Option<String>,
    pub folder_count: usize,
}

/// Structured result of an IMAP + SMTP connection test (sends no mail, saves nothing).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapConnectionTestResult {
    pub ok: bool,
    pub steps: Vec<ImapTestStepResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<ImapTestStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub is_google_auth_failure: bool,
    #[serde(default)]
    pub is_auth_failure: bool,
    #[serde(default)]
    pub supports_idle: bool,
    #[serde(default)]
    pub is_gmail_ext: bool,
    pub resolved_imap_host: String,
    pub resolved_imap_port: u16,
    pub resolved_imap_tls_mode: ImapTlsMode,
    pub resolved_smtp_host: String,
    pub resolved_smtp_port: u16,
    pub resolved_smtp_tls_mode: ImapTlsMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folders: Option<ImapDiscoveredFolders>,
}

/// On-demand attachment metadata shared across Gmail API and IMAP providers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentInfo {
    pub part_id: String,
    pub filename: String,
    pub size: Option<u64>,
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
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

/// Per-account source of top-level inbox tabs (`accounts.tab_source`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountTabSource {
    /// Gmail categories-on mode ("Tabs from Gmail"): top-level tabs inherited from `CATEGORY_*`.
    Gmail,
    /// Fallback mode ("Tabs by Hearth"): top-level tabs assigned locally by Hearth.
    #[default]
    Hearth,
}

impl AccountTabSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Gmail => "gmail",
            Self::Hearth => "hearth",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "gmail" => Some(Self::Gmail),
            "hearth" => Some(Self::Hearth),
            _ => None,
        }
    }

    pub fn display_label(&self) -> &'static str {
        match self {
            Self::Gmail => "Tabs from Gmail",
            Self::Hearth => "Tabs by Hearth",
        }
    }
}

/// Role of a row in the `categories` table.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CategoryKind {
    /// Top-level inbox tab (`primary`, `social`, `promotions`, `updates`, `forums`).
    #[default]
    Tab,
    /// Cross-category view tab (`needs-reply`).
    View,
    /// Sub-label nested under a parent tab (`receipts`, `shipping`, `security`, `notifications` under `updates`).
    SubLabel,
    /// System quarantine category (`spam`).
    System,
    /// Hidden legacy row retained for FK safety (`important`, `newsletters`).
    Legacy,
}

impl CategoryKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Tab => "tab",
            Self::View => "view",
            Self::SubLabel => "sub_label",
            Self::System => "system",
            Self::Legacy => "legacy",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "tab" => Some(Self::Tab),
            "view" => Some(Self::View),
            "sub_label" => Some(Self::SubLabel),
            "system" => Some(Self::System),
            "legacy" => Some(Self::Legacy),
            _ => None,
        }
    }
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
    #[serde(default)]
    pub parent_slug: Option<String>,
    #[serde(default)]
    pub kind: CategoryKind,
}

/// Origin of a `sender_rules` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SenderRuleSource {
    Correction,
}

impl SenderRuleSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Correction => "correction",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "correction" => Some(Self::Correction),
            _ => None,
        }
    }
}

/// Per-sender classification override stored in `sender_rules`.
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
    pub previous_sub_category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_classification_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_sub_classification_source: Option<String>,
    #[serde(default)]
    pub previous_needs_reply: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_needs_reply_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_ai_provider_id: Option<String>,
}

/// Optional multi-signal intelligence returned by Decision 2 / multi-question classifiers
/// in the same forward pass as tab classification.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ThreadDecisionSignals {
    /// Ordered urgency score (`0.0..=4.0`, where 0 = FYI/promo and 4 = critical/immediate).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgency_score: Option<f64>,
    /// Spread-aware confidence for `urgency_score` (`0.0..=1.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgency_confidence: Option<f64>,
    /// Phishing / impersonation / scam probability (`0.0..=1.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phishing_risk: Option<f64>,
    /// Whether the thread contains a concrete deadline or time-bound scheduling request.
    #[serde(default)]
    pub has_deadline: bool,
    /// IDs of user-defined natural-language Smart Rules matched on this thread.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub smart_rule_ids: Vec<String>,
}

impl ThreadDecisionSignals {
    pub fn is_empty(&self) -> bool {
        self.urgency_score.is_none()
            && self.urgency_confidence.is_none()
            && self.phishing_risk.is_none()
            && !self.has_deadline
            && self.smart_rule_ids.is_empty()
    }
}

/// User-defined natural-language Smart Rule evaluated via `noul` in a single Decision pass.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartRule {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub name: String,
    pub description: String,
    pub color: String,
    pub enabled: bool,
    pub min_confidence: f64,
    pub sort_order: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateSmartRuleRequest {
    #[serde(default)]
    pub account_id: Option<String>,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub min_confidence: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateSmartRuleRequest {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub min_confidence: Option<f64>,
    #[serde(default)]
    pub sort_order: Option<i32>,
}

/// Structured update payload for thread classification (top-level tab, Updates sub-label,
/// cross-category Needs Reply flag, and Decision 2 multi-signal metadata) with independent
/// manual-override protection.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ThreadClassificationUpdate {
    /// When `Some`, sets `threads.category_id` (inner `Option` allows clearing to `None`).
    pub category_id: Option<Option<String>>,
    /// Provenance for `category_id` when `category_id` is `Some`.
    pub classification_source: Option<Option<String>>,
    /// When `Some`, sets `threads.sub_category_id`.
    pub sub_category_id: Option<Option<String>>,
    /// Provenance for `sub_category_id` when `sub_category_id` is `Some`.
    pub sub_classification_source: Option<Option<String>>,
    /// When `Some`, sets `threads.needs_reply`.
    pub needs_reply: Option<bool>,
    /// Provenance for `needs_reply` when `needs_reply` is `Some`.
    pub needs_reply_source: Option<Option<String>>,
    /// Optional confidence score update.
    pub ai_confidence: Option<Option<f64>>,
    /// Optional provider ID update.
    pub ai_provider_id: Option<Option<String>>,
    /// Optional multi-signal decision metadata (`urgency`, `phishing_risk`, `has_deadline`, `smart_rule_ids`).
    #[serde(default)]
    pub decision_signals: Option<Option<ThreadDecisionSignals>>,
    /// When `true`, skips updating any dimension whose current stored source is `'manual'`.
    pub respect_manual: bool,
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
    #[serde(default)]
    pub sub_category_id: Option<String>,
    #[serde(default)]
    pub needs_reply: bool,
    #[serde(default)]
    pub needs_reply_source: Option<String>,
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
    #[serde(default)]
    pub sub_classification_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_signals: Option<ThreadDecisionSignals>,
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
    SetNeedsReply,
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

/// Outgoing attachment or inline image part carried by [`UserInitiatedSend`].
///
/// Implements a custom `Debug` that redacts raw `bytes` (logging only `bytes_len`)
/// so attachment payloads are never written to logs or panic output.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutgoingAttachment {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
    #[serde(default)]
    pub is_inline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

impl std::fmt::Debug for OutgoingAttachment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutgoingAttachment")
            .field("id", &self.id)
            .field("filename", &self.filename)
            .field("mime_type", &self.mime_type)
            .field("bytes_len", &self.bytes.len())
            .field("is_inline", &self.is_inline)
            .field("content_id", &self.content_id)
            .finish()
    }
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
    #[serde(default)]
    pub attachments: Vec<OutgoingAttachment>,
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
            attachments: Vec::new(),
            user_confirmed_send: true,
        })
    }

    /// Attaches outgoing file attachments and inline images to this confirmed send payload.
    pub fn with_attachments(mut self, attachments: Vec<OutgoingAttachment>) -> Self {
        self.attachments = attachments;
        self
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

/// Optional multimodal attachment part passed alongside text to Decision 2 (`image/*` or `application/pdf`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionAttachment {
    pub mime_type: String,
    /// Standard base64-encoded bytes.
    pub data_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

/// Single structured question inside a [`MultiDecisionRequest`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MultiDecisionQuestion {
    Choice {
        instructions: String,
        criteria: std::collections::BTreeMap<String, String>,
    },
    Noul {
        instructions: String,
    },
    Score {
        instructions: String,
        /// Ordered rubric levels (2..=255), from lowest (index 0) to highest.
        criteria: Vec<String>,
    },
}

/// Single-pass multi-question decision request (evaluates 1..=1000 independent questions
/// against one shared text or multimodal input).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MultiDecisionRequest {
    pub request_id: String,
    pub input_text: String,
    pub questions: std::collections::BTreeMap<String, MultiDecisionQuestion>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<DecisionAttachment>,
}

/// Parsed answer for one question key inside [`MultiDecisionResponse`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MultiDecisionAnswer {
    pub kind: DecisionTaskKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<String>,
    /// Probability for `noul` (0..=1) or top-choice probability.
    pub confidence: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noul: Option<f64>,
    /// Expected rubric score for `score` questions (`0.0..=(levels-1)`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub probabilities: Vec<LabelScore>,
}

/// Response from a single-pass multi-question decision call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MultiDecisionResponse {
    pub request_id: String,
    pub provider_id: String,
    pub model: String,
    pub answers: std::collections::BTreeMap<String, MultiDecisionAnswer>,
    pub latency_ms: u64,
    pub leaves_device: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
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
    CalendarSync,
    CalendarMutation,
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
    #[serde(default)]
    pub throttled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_attempt: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repair_count: Option<u32>,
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
    /// - "Sends email text"
    pub label: String,
    pub leaves_device: bool,
    pub is_cloud: bool,
}

/// Fixed 6-preset color identity for a Space (each verified >= 3:1 contrast on light & dark surfaces).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpaceColorPreset {
    Cobalt,
    Emerald,
    Amber,
    Rose,
    Violet,
    Teal,
}

impl SpaceColorPreset {
    pub const ALL: &'static [Self] = &[
        Self::Cobalt,
        Self::Emerald,
        Self::Amber,
        Self::Rose,
        Self::Violet,
        Self::Teal,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Cobalt => "cobalt",
            Self::Emerald => "emerald",
            Self::Amber => "amber",
            Self::Rose => "rose",
            Self::Violet => "violet",
            Self::Teal => "teal",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "cobalt" => Some(Self::Cobalt),
            "emerald" => Some(Self::Emerald),
            "amber" => Some(Self::Amber),
            "rose" => Some(Self::Rose),
            "violet" => Some(Self::Violet),
            "teal" => Some(Self::Teal),
            _ => None,
        }
    }
}

/// Account grouping stored locally in SQLite (`spaces` table + nullable `accounts.space_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Space {
    pub id: String,
    pub name: String,
    pub color_preset: SpaceColorPreset,
    pub sort_order: i64,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub account_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateSpaceRequest {
    pub name: String,
    pub color_preset: SpaceColorPreset,
    #[serde(default)]
    pub account_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateSpaceRequest {
    pub id: String,
    pub name: String,
    pub color_preset: SpaceColorPreset,
    #[serde(default)]
    pub account_ids: Option<Vec<String>>,
}
