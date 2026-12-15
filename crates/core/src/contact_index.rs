//! Local contact index for recipient autocomplete (GitHub issue #102, part A).
//!
//! Privacy invariants:
//! - Everything stays in the local SQLite database (`contact_addresses`, `contact_events`,
//!   `contact_index_state`).
//! - Zero network calls and zero `network_log` entries.
//! - Never logs email addresses, display names, or typed query text.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::Database;
use crate::error::{HearthError, Result};
use crate::types::{EmailAddress, GMAIL_SPAM_LABEL, SPAM_CATEGORY_ID};

/// Weight when the user sent mail to an address in `To`.
pub const CONTACT_WEIGHT_SENT_TO: f64 = 3.0;
/// Weight when the user sent mail to an address in `Cc` or `Bcc`.
pub const CONTACT_WEIGHT_SENT_CC_BCC: f64 = 1.5;
/// Weight when an address sent mail to the user (`From`).
pub const CONTACT_WEIGHT_RECEIVED_FROM: f64 = 1.0;
/// Weight when an address appeared as a co-recipient on mail the user received.
pub const CONTACT_WEIGHT_CO_RECIPIENT: f64 = 0.25;

/// Recency decay half-life in days (90 days).
pub const CONTACT_HALF_LIFE_DAYS: f64 = 90.0;
/// Recency decay half-life in seconds.
pub const CONTACT_HALF_LIFE_SECS: f64 = CONTACT_HALF_LIFE_DAYS * 86_400.0;

/// Fixed reference epoch (`2026-01-01T00:00:00Z`) used to store exact exponential decay sums
/// without periodic rewrites.
///
/// Because `Σ w_i * 0.5^((now - t_i)/H) = 0.5^((now - t_ref)/H) * Σ w_i * 2^((t_i - t_ref)/H)`,
/// storing `score_weight_ref = Σ w_i * 2^((t_i - t_ref)/H)` produces the exact decayed score
/// for any query timestamp `now` in O(1) while preserving exact relative ordering in SQLite.
pub const CONTACT_SCORE_REF_EPOCH: i64 = 1_767_225_600;

/// Score multiplier for contacts known to the `From` account.
pub const CONTACT_MULTIPLIER_FROM_ACCOUNT: f64 = 3.0;
/// Score multiplier for contacts known to another account in the same Space.
pub const CONTACT_MULTIPLIER_SPACE_PEER: f64 = 1.0;
/// Score multiplier for contacts known only to accounts outside the Space.
pub const CONTACT_MULTIPLIER_OUTSIDE_SPACE: f64 = 0.25;

/// Default and maximum number of autocomplete suggestions returned.
pub const DEFAULT_CONTACT_SEARCH_LIMIT: usize = 8;
pub const MAX_CONTACT_SEARCH_LIMIT: usize = 8;

/// Default batch size for resumable background upgrade backfill by `messages.rowid`.
pub const DEFAULT_CONTACT_BACKFILL_BATCH_SIZE: usize = 500;

/// `app_metadata` key storing declared self aliases (`Vec<String>` JSON).
pub const METADATA_CONTACT_SELF_ALIASES: &str = "contact_self_aliases_json";

/// Tiny positive score floor for optional-source contacts (Contacts / People / CardDAV)
/// that have zero mail history, ensuring they rank strictly below anyone the user has emailed.
const OPTIONAL_SOURCE_ZERO_HISTORY_SCORE: f64 = 1e-30;

/// One contact card imported from an optional source (macOS Contacts, Google People, CardDAV).
///
/// Cards with multiple addresses share the card's `display_name` as separate rows in
/// `contact_addresses`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OptionalContactCard {
    pub display_name: Option<String>,
    pub emails: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactSource {
    Mail,
    Contacts,
    People,
    Carddav,
}

impl ContactSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mail => "mail",
            Self::Contacts => "contacts",
            Self::People => "people",
            Self::Carddav => "carddav",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "contacts" => Self::Contacts,
            "people" => Self::People,
            "carddav" => Self::Carddav,
            _ => Self::Mail,
        }
    }

    pub fn is_optional_source(self) -> bool {
        !matches!(self, Self::Mail)
    }

    fn priority(self) -> u8 {
        match self {
            Self::Contacts => 3,
            Self::People => 2,
            Self::Carddav => 1,
            Self::Mail => 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactNameSource {
    None,
    Mail,
    Contacts,
    People,
    Carddav,
}

impl ContactNameSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Mail => "mail",
            Self::Contacts => "contacts",
            Self::People => "people",
            Self::Carddav => "carddav",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "mail" => Self::Mail,
            "contacts" => Self::Contacts,
            "people" => Self::People,
            "carddav" => Self::Carddav,
            _ => Self::None,
        }
    }

    /// Higher number = higher display name priority (optional contacts sources > mail > none).
    pub fn priority(self) -> u8 {
        match self {
            Self::Contacts | Self::People | Self::Carddav => 2,
            Self::Mail => 1,
            Self::None => 0,
        }
    }

    pub fn from_contact_source(source: ContactSource) -> Self {
        match source {
            ContactSource::Mail => Self::Mail,
            ContactSource::Contacts => Self::Contacts,
            ContactSource::People => Self::People,
            ContactSource::Carddav => Self::Carddav,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactEventRole {
    SentTo,
    SentCcBcc,
    ReceivedFrom,
    CoRecipient,
}

impl ContactEventRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SentTo => "sent_to",
            Self::SentCcBcc => "sent_cc_bcc",
            Self::ReceivedFrom => "received_from",
            Self::CoRecipient => "co_recipient",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "sent_to" => Some(Self::SentTo),
            "sent_cc_bcc" => Some(Self::SentCcBcc),
            "received_from" => Some(Self::ReceivedFrom),
            "co_recipient" => Some(Self::CoRecipient),
            _ => None,
        }
    }

    pub fn weight(self) -> f64 {
        match self {
            Self::SentTo => CONTACT_WEIGHT_SENT_TO,
            Self::SentCcBcc => CONTACT_WEIGHT_SENT_CC_BCC,
            Self::ReceivedFrom => CONTACT_WEIGHT_RECEIVED_FROM,
            Self::CoRecipient => CONTACT_WEIGHT_CO_RECIPIENT,
        }
    }

    fn name_tiebreak_priority(self) -> u8 {
        match self {
            Self::SentTo => 4,
            Self::ReceivedFrom => 3,
            Self::SentCcBcc => 2,
            Self::CoRecipient => 1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactMatchTier {
    Prefix,
    Substring,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContactSuggestion {
    pub email: String,
    pub display_name: Option<String>,
    pub primary_account_id: String,
    pub primary_account_email: Option<String>,
    pub score: f64,
    pub match_tier: ContactMatchTier,
    pub source: ContactSource,
    pub last_sent_to_at: Option<i64>,
    pub last_seen_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ContactSearchRequest {
    pub query: String,
    pub from_account_id: String,
    #[serde(default)]
    pub space_account_ids: Vec<String>,
    #[serde(default)]
    pub self_aliases: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional Unix timestamp override for deterministic scoring tests; defaults to `Utc::now()`.
    #[serde(default)]
    pub now_ts: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForgottenContact {
    pub email: String,
    pub display_name: Option<String>,
    pub account_ids: Vec<String>,
    pub last_seen_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactIndexState {
    pub account_id: String,
    pub last_indexed_rowid: i64,
    pub backfill_complete: bool,
    pub indexed_message_count: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackfillBatchResult {
    pub account_id: String,
    pub scanned_messages: usize,
    pub indexed_messages: usize,
    pub last_indexed_rowid: i64,
    pub backfill_complete: bool,
}

/// Normalizes an email address to lowercase and trimmed form, rejecting empty or malformed inputs.
pub fn normalize_email(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Unwrap optional angle-bracket form such as "Name <user@example.com>" or "<user@example.com>".
    let candidate = if let (Some(lt), Some(gt)) = (trimmed.rfind('<'), trimmed.rfind('>')) {
        if lt < gt {
            trimmed[lt + 1..gt].trim()
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    let lower = candidate.to_lowercase();
    let (local, domain) = lower.split_once('@')?;
    if local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || !domain.contains('.')
        || lower.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(lower)
}

/// Cleans a raw display name seen in mail headers, stripping quotes/extra whitespace and
/// rejecting names that are empty or identical to the email address itself.
pub fn sanitize_display_name(raw: Option<&str>, email_norm: &str) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let stripped = text
        .trim_matches(|c| matches!(c, '"' | '\'' | '<' | '>'))
        .trim();
    if stripped.is_empty() {
        return None;
    }
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.eq_ignore_ascii_case(email_norm) {
        return None;
    }
    Some(collapsed)
}

/// Extracts lowercased `(first_token, last_token)` from a display name for prefix indexing.
///
/// Punctuation around tokens (e.g. `"Doe, Jane"` or `"(Team)"`) is stripped so both tokens match.
pub fn extract_name_tokens(display_name: &str) -> (Option<String>, Option<String>) {
    let tokens: Vec<String> = display_name
        .split_whitespace()
        .map(|tok| {
            tok.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '-')
                .to_lowercase()
        })
        .filter(|tok| !tok.is_empty())
        .collect();

    match tokens.as_slice() {
        [] => (None, None),
        [only] => (Some(only.clone()), None),
        [first, .., last] => (Some(first.clone()), Some(last.clone())),
    }
}

/// Matches the exact `isNoReplyAddress` local-part heuristic from `src/ui/compose/helpers.ts`:
/// `/(^|[._+-])(no[-._]?reply|do[-._]?not[-._]?reply|donotreply)([._+-]|$)/i`.
pub fn is_no_reply_address(address_or_email: &str) -> bool {
    let trimmed = address_or_email.trim();
    if trimmed.is_empty() {
        return false;
    }
    let email = if let (Some(lt), Some(gt)) = (trimmed.rfind('<'), trimmed.rfind('>')) {
        if lt < gt {
            trimmed[lt + 1..gt].trim()
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    let Some((local_raw, _domain)) = email.split_once('@') else {
        return false;
    };
    let local = local_raw.trim().to_ascii_lowercase();
    if local.is_empty() {
        return false;
    }

    let bytes = local.as_bytes();
    let is_delim = |b: u8| matches!(b, b'.' | b'_' | b'+' | b'-');
    let is_inner_sep = |b: u8| matches!(b, b'-' | b'.' | b'_');

    for i in 0..bytes.len() {
        if i > 0 && !is_delim(bytes[i - 1]) {
            continue;
        }
        // Check `no[-._]?reply`
        if bytes[i..].starts_with(b"no") {
            let mut pos = i + 2;
            if pos < bytes.len() && is_inner_sep(bytes[pos]) {
                pos += 1;
            }
            if bytes[pos..].starts_with(b"reply") {
                let end = pos + 5;
                if end == bytes.len() || is_delim(bytes[end]) {
                    return true;
                }
            }
        }
        // Check `do[-._]?not[-._]?reply` (also covers `donotreply`)
        if bytes[i..].starts_with(b"do") {
            let mut pos = i + 2;
            if pos < bytes.len() && is_inner_sep(bytes[pos]) {
                pos += 1;
            }
            if bytes[pos..].starts_with(b"not") {
                pos += 3;
                if pos < bytes.len() && is_inner_sep(bytes[pos]) {
                    pos += 1;
                }
                if bytes[pos..].starts_with(b"reply") {
                    let end = pos + 5;
                    if end == bytes.len() || is_delim(bytes[end]) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Returns `true` if `headers_json` contains any bulk mail header signal:
/// `List-Unsubscribe`, `List-Id`, or `Precedence: bulk|list|junk` (case-insensitive).
///
/// Accepts both JSON objects (`{"List-Id": "..."}`) and header arrays
/// (`[{"name": "List-Id", "value": "..."}]`).
pub fn has_bulk_headers(headers_json: Option<&Value>) -> bool {
    let Some(val) = headers_json else {
        return false;
    };

    let check_pair = |name: &str, value: &str| -> bool {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return false;
        }
        if name.eq_ignore_ascii_case("list-unsubscribe") || name.eq_ignore_ascii_case("list-id") {
            return true;
        }
        if name.eq_ignore_ascii_case("precedence") {
            let lower = trimmed.to_ascii_lowercase();
            return lower
                .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
                .any(|tok| matches!(tok, "bulk" | "list" | "junk"));
        }
        false
    };

    if let Some(obj) = val.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                if check_pair(k, s) {
                    return true;
                }
            } else if let Some(arr) = v.as_array() {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        if check_pair(k, s) {
                            return true;
                        }
                    }
                }
            }
        }
    } else if let Some(arr) = val.as_array() {
        for item in arr {
            if let (Some(name), Some(value)) = (
                item.get("name").and_then(Value::as_str),
                item.get("value").and_then(Value::as_str),
            ) {
                if check_pair(name, value) {
                    return true;
                }
            }
        }
    }

    false
}

/// Computes the exact decayed contribution at `CONTACT_SCORE_REF_EPOCH` for one event.
#[inline]
pub fn event_score_weight_ref(weight: f64, event_ts: i64) -> f64 {
    let delta_secs = (event_ts - CONTACT_SCORE_REF_EPOCH) as f64;
    weight * 2.0_f64.powf(delta_secs / CONTACT_HALF_LIFE_SECS)
}

/// Converts a stored `score_weight_ref` into the exact decayed score at `now_ts`:
/// `score(now) = Σ weight * 0.5^((now - event_ts) / 90d)`.
#[inline]
pub fn decayed_score_at(score_weight_ref: f64, now_ts: i64) -> f64 {
    if score_weight_ref <= 0.0 {
        return 0.0;
    }
    let delta_secs = (now_ts - CONTACT_SCORE_REF_EPOCH) as f64;
    score_weight_ref * 0.5_f64.powf(delta_secs / CONTACT_HALF_LIFE_SECS)
}

/// Computes the exclusive upper bound for a SQLite `BINARY` prefix range scan
/// (`col >= prefix AND col < upper`).
pub fn prefix_upper_bound(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(c) = chars.pop() {
        let mut next_u32 = (c as u32).saturating_add(1);
        if (0xD800..=0xDFFF).contains(&next_u32) {
            next_u32 = 0xE000;
        }
        if let Some(next_char) = char::from_u32(next_u32) {
            chars.push(next_char);
            return Some(chars.into_iter().collect());
        }
    }
    None
}

fn parse_rfc3339_ts(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp())
}

/// Loads persisted self aliases from `app_metadata`.
pub fn load_contact_self_aliases_conn(conn: &Connection) -> Result<Vec<String>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = ?1",
            params![METADATA_CONTACT_SELF_ALIASES],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let parsed: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in parsed {
        if let Some(norm) = normalize_email(&item) {
            if seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    Ok(out)
}

/// Persists declared self aliases in `app_metadata` (normalized, deduplicated).
pub fn save_contact_self_aliases_conn(
    conn: &Connection,
    aliases: &[String],
) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    let mut cleaned = Vec::new();
    for raw in aliases {
        if let Some(norm) = normalize_email(raw) {
            if seen.insert(norm.clone()) {
                cleaned.push(norm);
            }
        }
    }
    let json =
        serde_json::to_string(&cleaned).map_err(|e| HearthError::Serialization(e.to_string()))?;
    let now_str = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO app_metadata (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at",
        params![METADATA_CONTACT_SELF_ALIASES, json, now_str],
    )?;
    Ok(cleaned)
}

struct MessageForIndex {
    rowid: i64,
    local_message_id: String,
    thread_id: String,
    account_id: String,
    provider_message_id: String,
    from_json: String,
    to_json: String,
    cc_json: String,
    bcc_json: String,
    sent_at: String,
    created_at: String,
    is_draft: bool,
    headers_json: Option<String>,
    thread_is_excluded: bool,
    msg_has_excluded_label: bool,
}

struct PendingEvent {
    email_norm: String,
    role: ContactEventRole,
    weight: f64,
    event_ts: i64,
    display_name: Option<String>,
    is_bulk_signal: bool,
}

fn load_account_email_map_conn(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT id, email FROM accounts")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = HashMap::new();
    for row in rows {
        let (id, email) = row?;
        if let Some(norm) = normalize_email(&email) {
            out.insert(id, norm);
        }
    }
    Ok(out)
}

fn extract_events_from_message(
    msg: &MessageForIndex,
    account_email: Option<&str>,
    self_aliases: &HashSet<String>,
) -> Vec<PendingEvent> {
    if msg.is_draft || msg.thread_is_excluded || msg.msg_has_excluded_label {
        return Vec::new();
    }

    let event_ts = parse_rfc3339_ts(&msg.sent_at)
        .or_else(|| parse_rfc3339_ts(&msg.created_at))
        .unwrap_or(0);

    let from_addr: Option<EmailAddress> = serde_json::from_str(&msg.from_json).ok();
    let to_addrs: Vec<EmailAddress> = serde_json::from_str(&msg.to_json).unwrap_or_default();
    let cc_addrs: Vec<EmailAddress> = serde_json::from_str(&msg.cc_json).unwrap_or_default();
    let bcc_addrs: Vec<EmailAddress> = serde_json::from_str(&msg.bcc_json).unwrap_or_default();

    let headers_val: Option<Value> = msg
        .headers_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let bulk_signal = has_bulk_headers(headers_val.as_ref());

    let is_this_account_or_alias = |email_norm: &str| -> bool {
        account_email.is_some_and(|acct| acct == email_norm) || self_aliases.contains(email_norm)
    };

    let from_norm = from_addr
        .as_ref()
        .and_then(|addr| normalize_email(&addr.email));
    let sent_by_self = from_norm.as_deref().is_some_and(is_this_account_or_alias);

    let mut events = Vec::new();
    let mut seen_emails: HashSet<String> = HashSet::new();

    if sent_by_self {
        // Sent by Gu (From is this account or a declared self alias):
        // To recipients get weight 3.0; Cc/Bcc recipients (not already in To) get weight 1.5.
        for addr in &to_addrs {
            let Some(email_norm) = normalize_email(&addr.email) else {
                continue;
            };
            if is_this_account_or_alias(&email_norm) || !seen_emails.insert(email_norm.clone()) {
                continue;
            }
            let display_name = sanitize_display_name(addr.name.as_deref(), &email_norm);
            events.push(PendingEvent {
                email_norm,
                role: ContactEventRole::SentTo,
                weight: ContactEventRole::SentTo.weight(),
                event_ts,
                display_name,
                is_bulk_signal: false,
            });
        }
        for addr in cc_addrs.iter().chain(bcc_addrs.iter()) {
            let Some(email_norm) = normalize_email(&addr.email) else {
                continue;
            };
            if is_this_account_or_alias(&email_norm) || !seen_emails.insert(email_norm.clone()) {
                continue;
            }
            let display_name = sanitize_display_name(addr.name.as_deref(), &email_norm);
            events.push(PendingEvent {
                email_norm,
                role: ContactEventRole::SentCcBcc,
                weight: ContactEventRole::SentCcBcc.weight(),
                event_ts,
                display_name,
                is_bulk_signal: false,
            });
        }
    } else {
        // Received mail:
        // From gets weight 1.0 (carrying bulk signal if bulk headers are present).
        if let (Some(addr), Some(email_norm)) = (from_addr.as_ref(), from_norm) {
            if seen_emails.insert(email_norm.clone()) {
                let display_name = sanitize_display_name(addr.name.as_deref(), &email_norm);
                events.push(PendingEvent {
                    email_norm,
                    role: ContactEventRole::ReceivedFrom,
                    weight: ContactEventRole::ReceivedFrom.weight(),
                    event_ts,
                    display_name,
                    is_bulk_signal: bulk_signal,
                });
            }
        }
        // Co-recipients on received mail get weight 0.25.
        for addr in to_addrs
            .iter()
            .chain(cc_addrs.iter())
            .chain(bcc_addrs.iter())
        {
            let Some(email_norm) = normalize_email(&addr.email) else {
                continue;
            };
            if is_this_account_or_alias(&email_norm) || !seen_emails.insert(email_norm.clone()) {
                continue;
            }
            let display_name = sanitize_display_name(addr.name.as_deref(), &email_norm);
            events.push(PendingEvent {
                email_norm,
                role: ContactEventRole::CoRecipient,
                weight: ContactEventRole::CoRecipient.weight(),
                event_ts,
                display_name,
                is_bulk_signal: false,
            });
        }
    }

    events
}

fn message_event_key(msg: &MessageForIndex) -> &str {
    let trimmed = msg.provider_message_id.trim();
    if trimmed.is_empty() {
        &msg.local_message_id
    } else {
        trimmed
    }
}

fn upsert_message_events_conn(
    conn: &Connection,
    msg: &MessageForIndex,
    account_email: Option<&str>,
    self_aliases: &HashSet<String>,
    dirty: &mut HashSet<(String, String)>,
) -> Result<bool> {
    let msg_key = message_event_key(msg);

    if msg.is_draft || msg.thread_is_excluded || msg.msg_has_excluded_label {
        // If this message was previously indexed and later became draft/spam/trashed,
        // subtract its events.
        let mut stmt = conn.prepare(
            "SELECT email_norm FROM contact_events
             WHERE account_id = ?1 AND (message_id = ?2 OR local_message_id = ?3)",
        )?;
        let rows = stmt.query_map(
            params![&msg.account_id, msg_key, &msg.local_message_id],
            |row| row.get::<_, String>(0),
        )?;
        let mut found = false;
        for row in rows {
            dirty.insert((msg.account_id.clone(), row?));
            found = true;
        }
        drop(stmt);
        if found {
            conn.execute(
                "DELETE FROM contact_events
                 WHERE account_id = ?1 AND (message_id = ?2 OR local_message_id = ?3)",
                params![&msg.account_id, msg_key, &msg.local_message_id],
            )?;
        }
        return Ok(false);
    }

    // Link any pre-existing events recorded on `send_message` (e.g. Bcc recipients)
    // to this message's local_message_id and thread_id so future deletions subtract them too.
    conn.execute(
        "UPDATE contact_events
         SET local_message_id = COALESCE(local_message_id, ?3),
             thread_id = COALESCE(?4, thread_id)
         WHERE account_id = ?1 AND message_id = ?2",
        params![
            &msg.account_id,
            msg_key,
            &msg.local_message_id,
            &msg.thread_id
        ],
    )?;

    let events = extract_events_from_message(msg, account_email, self_aliases);
    if events.is_empty() {
        return Ok(false);
    }

    let mut upsert_stmt = conn.prepare_cached(
        "INSERT INTO contact_events (
            account_id, message_id, local_message_id, thread_id,
            email_norm, role, weight, event_ts, display_name, is_bulk_signal
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(account_id, message_id, email_norm, role) DO UPDATE SET
            local_message_id = COALESCE(excluded.local_message_id, contact_events.local_message_id),
            thread_id = COALESCE(excluded.thread_id, contact_events.thread_id),
            display_name = COALESCE(excluded.display_name, contact_events.display_name),
            is_bulk_signal = MAX(contact_events.is_bulk_signal, excluded.is_bulk_signal)",
    )?;

    for ev in events {
        upsert_stmt.execute(params![
            &msg.account_id,
            msg_key,
            &msg.local_message_id,
            &msg.thread_id,
            &ev.email_norm,
            ev.role.as_str(),
            ev.weight,
            ev.event_ts,
            ev.display_name,
            if ev.is_bulk_signal { 1 } else { 0 },
        ])?;
        dirty.insert((msg.account_id.clone(), ev.email_norm));
    }

    Ok(true)
}

struct ExistingContactMeta {
    display_name: Option<String>,
    name_source: String,
    name_seen_at: Option<i64>,
    forgotten: bool,
    source: String,
}

/// Recomputes one `(account_id, email_norm)` row in `contact_addresses` from `contact_events`,
/// preserving `forgotten` and any higher-priority optional contacts source data.
pub fn recompute_contact_address_conn(
    conn: &Connection,
    account_id: &str,
    email_norm: &str,
) -> Result<()> {
    let existing: Option<ExistingContactMeta> = conn
        .query_row(
            "SELECT display_name, name_source, name_seen_at, forgotten, source
             FROM contact_addresses
             WHERE account_id = ?1 AND email_norm = ?2",
            params![account_id, email_norm],
            |row| {
                Ok(ExistingContactMeta {
                    display_name: row.get(0)?,
                    name_source: row.get(1)?,
                    name_seen_at: row.get(2)?,
                    forgotten: row.get::<_, i64>(3)? != 0,
                    source: row.get(4)?,
                })
            },
        )
        .optional()?;

    let mut stmt = conn.prepare_cached(
        "SELECT role, weight, event_ts, display_name, is_bulk_signal, message_id
         FROM contact_events
         WHERE account_id = ?1 AND email_norm = ?2",
    )?;
    let rows = stmt.query_map(params![account_id, email_norm], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, f64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, i64>(4)? != 0,
            row.get::<_, String>(5)?,
        ))
    })?;

    let mut sent_to_count: i64 = 0;
    let mut sent_cc_bcc_count: i64 = 0;
    let mut received_from_count: i64 = 0;
    let mut co_recipient_count: i64 = 0;
    let mut score_weight_ref: f64 = 0.0;
    let mut last_sent_to_at: Option<i64> = None;
    let mut last_seen_at: Option<i64> = None;
    let mut is_bulk = false;
    let mut total_events: i64 = 0;

    // Best mail-derived display name: newest non-empty name by (event_ts, role priority, message_id).
    let mut best_mail_name: Option<(i64, u8, String, String)> = None;

    for row in rows {
        let (role_str, weight, event_ts, display_name, bulk_sig, message_id) = row?;
        let Some(role) = ContactEventRole::parse(&role_str) else {
            continue;
        };
        total_events += 1;
        match role {
            ContactEventRole::SentTo => {
                sent_to_count += 1;
                last_sent_to_at = Some(last_sent_to_at.map_or(event_ts, |cur| cur.max(event_ts)));
            }
            ContactEventRole::SentCcBcc => {
                sent_cc_bcc_count += 1;
                last_sent_to_at = Some(last_sent_to_at.map_or(event_ts, |cur| cur.max(event_ts)));
            }
            ContactEventRole::ReceivedFrom => {
                received_from_count += 1;
                if bulk_sig {
                    is_bulk = true;
                }
            }
            ContactEventRole::CoRecipient => {
                co_recipient_count += 1;
            }
        }
        last_seen_at = Some(last_seen_at.map_or(event_ts, |cur| cur.max(event_ts)));
        score_weight_ref += event_score_weight_ref(weight, event_ts);

        if let Some(clean_name) = sanitize_display_name(display_name.as_deref(), email_norm) {
            let role_prio = role.name_tiebreak_priority();
            let replace = match &best_mail_name {
                None => true,
                Some((cur_ts, cur_prio, cur_mid, _)) => {
                    (event_ts, role_prio, &message_id) > (*cur_ts, *cur_prio, cur_mid)
                }
            };
            if replace {
                best_mail_name = Some((event_ts, role_prio, message_id, clean_name));
            }
        }
    }
    drop(stmt);

    if total_events == 0 {
        if let Some(meta) = existing {
            let source = ContactSource::parse(&meta.source);
            if source.is_optional_source() || meta.forgotten {
                conn.execute(
                    "UPDATE contact_addresses
                     SET sent_to_count = 0,
                         sent_cc_bcc_count = 0,
                         received_from_count = 0,
                         co_recipient_count = 0,
                         score_weight_ref = 0.0,
                         last_sent_to_at = NULL,
                         last_seen_at = NULL,
                         is_bulk = 0
                     WHERE account_id = ?1 AND email_norm = ?2",
                    params![account_id, email_norm],
                )?;
            } else {
                conn.execute(
                    "DELETE FROM contact_addresses WHERE account_id = ?1 AND email_norm = ?2",
                    params![account_id, email_norm],
                )?;
            }
        }
        return Ok(());
    }

    let (existing_name, existing_name_source, existing_name_seen_at, forgotten, existing_source) =
        match existing {
            Some(meta) => (
                meta.display_name,
                ContactNameSource::parse(&meta.name_source),
                meta.name_seen_at,
                meta.forgotten,
                ContactSource::parse(&meta.source),
            ),
            None => (
                None,
                ContactNameSource::None,
                None,
                false,
                ContactSource::Mail,
            ),
        };

    // Name priority: optional contacts source > newest non-empty mail name > none.
    let (final_name, final_name_source, final_name_seen_at) = if existing_name_source.priority()
        > ContactNameSource::Mail.priority()
        && existing_name
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
    {
        (existing_name, existing_name_source, existing_name_seen_at)
    } else if let Some((ts, _, _, mail_name)) = best_mail_name {
        (Some(mail_name), ContactNameSource::Mail, Some(ts))
    } else {
        (None, ContactNameSource::None, None)
    };

    let (first_name_norm, last_name_norm) = final_name
        .as_deref()
        .map(extract_name_tokens)
        .unwrap_or((None, None));

    conn.execute(
        "INSERT INTO contact_addresses (
            account_id, email_norm, display_name, first_name_norm, last_name_norm,
            name_source, name_seen_at,
            sent_to_count, sent_cc_bcc_count, received_from_count, co_recipient_count,
            score_weight_ref, last_sent_to_at, last_seen_at, is_bulk, forgotten, source
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5,
            ?6, ?7,
            ?8, ?9, ?10, ?11,
            ?12, ?13, ?14, ?15, ?16, ?17
         )
         ON CONFLICT(account_id, email_norm) DO UPDATE SET
            display_name = excluded.display_name,
            first_name_norm = excluded.first_name_norm,
            last_name_norm = excluded.last_name_norm,
            name_source = excluded.name_source,
            name_seen_at = excluded.name_seen_at,
            sent_to_count = excluded.sent_to_count,
            sent_cc_bcc_count = excluded.sent_cc_bcc_count,
            received_from_count = excluded.received_from_count,
            co_recipient_count = excluded.co_recipient_count,
            score_weight_ref = excluded.score_weight_ref,
            last_sent_to_at = excluded.last_sent_to_at,
            last_seen_at = excluded.last_seen_at,
            is_bulk = excluded.is_bulk,
            forgotten = MAX(contact_addresses.forgotten, excluded.forgotten),
            source = excluded.source",
        params![
            account_id,
            email_norm,
            final_name,
            first_name_norm,
            last_name_norm,
            final_name_source.as_str(),
            final_name_seen_at,
            sent_to_count,
            sent_cc_bcc_count,
            received_from_count,
            co_recipient_count,
            score_weight_ref,
            last_sent_to_at,
            last_seen_at,
            if is_bulk { 1 } else { 0 },
            if forgotten { 1 } else { 0 },
            existing_source.as_str(),
        ],
    )?;

    Ok(())
}

fn recompute_dirty_addresses_conn(
    conn: &Connection,
    dirty: &HashSet<(String, String)>,
) -> Result<()> {
    for (account_id, email_norm) in dirty {
        recompute_contact_address_conn(conn, account_id, email_norm)?;
    }
    Ok(())
}

/// Subtracts `contact_events` for threads about to be deleted (matched by either local `threads.id`
/// or `threads.provider_thread_id`) and recomputes affected `contact_addresses`.
///
/// Must be called BEFORE `DELETE FROM threads` inside the same transaction so child message IDs
/// can still be resolved cleanly.
pub fn subtract_deleted_threads_conn(conn: &Connection, deleted_ids: &[String]) -> Result<usize> {
    if deleted_ids.is_empty() {
        return Ok(0);
    }

    let mut thread_ids: HashSet<String> = HashSet::new();
    let mut find_thr =
        conn.prepare("SELECT id FROM threads WHERE id = ?1 OR provider_thread_id = ?1")?;
    for raw_id in deleted_ids {
        let rows = find_thr.query_map(params![raw_id], |row| row.get::<_, String>(0))?;
        for row in rows {
            thread_ids.insert(row?);
        }
        // Also check direct thread_id matches in case threads were already removed.
        thread_ids.insert(raw_id.clone());
    }
    drop(find_thr);

    let mut dirty: HashSet<(String, String)> = HashSet::new();
    let mut deleted_events = 0usize;

    for tid in &thread_ids {
        // Collect all events attached to this thread (by thread_id, local_message_id, or provider_message_id).
        let mut msg_keys: Vec<(String, String, String)> = Vec::new();
        let mut msg_stmt = conn.prepare_cached(
            "SELECT account_id, id, provider_message_id FROM messages WHERE thread_id = ?1",
        )?;
        let mrows = msg_stmt.query_map(params![tid], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for r in mrows {
            msg_keys.push(r?);
        }
        drop(msg_stmt);

        let mut ev_by_thread = conn.prepare_cached(
            "SELECT account_id, email_norm FROM contact_events WHERE thread_id = ?1",
        )?;
        let rows = ev_by_thread.query_map(params![tid], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for r in rows {
            dirty.insert(r?);
        }
        drop(ev_by_thread);

        deleted_events += conn.execute(
            "DELETE FROM contact_events WHERE thread_id = ?1",
            params![tid],
        )?;

        for (account_id, local_mid, provider_mid) in msg_keys {
            let mut ev_by_msg = conn.prepare_cached(
                "SELECT email_norm FROM contact_events
                 WHERE account_id = ?1 AND (local_message_id = ?2 OR message_id = ?3)",
            )?;
            let rows = ev_by_msg
                .query_map(params![&account_id, &local_mid, &provider_mid], |r| {
                    r.get::<_, String>(0)
                })?;
            for r in rows {
                dirty.insert((account_id.clone(), r?));
            }
            drop(ev_by_msg);

            deleted_events += conn.execute(
                "DELETE FROM contact_events
                 WHERE account_id = ?1 AND (local_message_id = ?2 OR message_id = ?3)",
                params![&account_id, &local_mid, &provider_mid],
            )?;
        }
    }

    recompute_dirty_addresses_conn(conn, &dirty)?;
    Ok(deleted_events)
}

/// Incrementally indexes (or subtracts, if spam/trashed/draft) all messages belonging to
/// `thread_ids` inside an active SQLite transaction/connection.
pub fn index_threads_conn(conn: &Connection, thread_ids: &[String]) -> Result<usize> {
    if thread_ids.is_empty() {
        return Ok(0);
    }

    let account_emails = load_account_email_map_conn(conn)?;
    let self_aliases: HashSet<String> = load_contact_self_aliases_conn(conn)?.into_iter().collect();
    let mut dirty: HashSet<(String, String)> = HashSet::new();
    let mut indexed = 0usize;

    let mut stmt = conn.prepare_cached(
        "SELECT m.rowid, m.id, m.thread_id, m.account_id, m.provider_message_id,
                m.from_json, m.to_json, m.cc_json, m.bcc_json, m.sent_at, m.created_at,
                m.is_draft, m.headers_json,
                (
                    t.is_trashed != 0
                    OR COALESCE(t.category_id, '') = ?2
                    OR EXISTS (
                        SELECT 1 FROM thread_labels tl
                        JOIN labels l ON l.id = tl.label_id
                        WHERE tl.thread_id = t.id
                          AND UPPER(l.provider_label_id) IN (?3, 'TRASH')
                    )
                ) AS thread_excluded,
                EXISTS (
                    SELECT 1 FROM message_labels ml
                    JOIN labels l ON l.id = ml.label_id
                    WHERE ml.message_id = m.id
                      AND UPPER(l.provider_label_id) IN (?3, 'TRASH', 'DRAFT')
                ) AS msg_excluded
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE m.thread_id = ?1
         ORDER BY m.rowid ASC",
    )?;

    let mut messages = Vec::new();
    for tid in thread_ids {
        let rows = stmt.query_map(params![tid, SPAM_CATEGORY_ID, GMAIL_SPAM_LABEL], |row| {
            Ok(MessageForIndex {
                rowid: row.get(0)?,
                local_message_id: row.get(1)?,
                thread_id: row.get(2)?,
                account_id: row.get(3)?,
                provider_message_id: row.get(4)?,
                from_json: row.get(5)?,
                to_json: row.get(6)?,
                cc_json: row.get(7)?,
                bcc_json: row.get(8)?,
                sent_at: row.get(9)?,
                created_at: row.get(10)?,
                is_draft: row.get::<_, i64>(11)? != 0,
                headers_json: row.get(12)?,
                thread_is_excluded: row.get::<_, i64>(13)? != 0,
                msg_has_excluded_label: row.get::<_, i64>(14)? != 0,
            })
        })?;
        for row in rows {
            messages.push(row?);
        }
    }
    drop(stmt);

    for msg in &messages {
        let acct_email = account_emails.get(&msg.account_id).map(String::as_str);
        if upsert_message_events_conn(conn, msg, acct_email, &self_aliases, &mut dirty)? {
            indexed += 1;
        }
    }

    recompute_dirty_addresses_conn(conn, &dirty)?;
    Ok(indexed)
}

/// Indexes a successfully sent message immediately (including `To`, `Cc`, and `Bcc` recipients).
///
/// Keyed by `(account_id, provider_message_id, email_norm, role)` so when sync later fetches the
/// same sent message from the provider, it is deduplicated and never double-counted.
#[allow(clippy::too_many_arguments)]
pub fn index_sent_message_conn(
    conn: &Connection,
    account_id: &str,
    provider_message_id: &str,
    thread_id: Option<&str>,
    to: &[EmailAddress],
    cc: &[EmailAddress],
    bcc: &[EmailAddress],
    sent_at: DateTime<Utc>,
) -> Result<usize> {
    let msg_key = provider_message_id.trim();
    if msg_key.is_empty() {
        return Ok(0);
    }

    let account_emails = load_account_email_map_conn(conn)?;
    let self_aliases: HashSet<String> = load_contact_self_aliases_conn(conn)?.into_iter().collect();
    let acct_email = account_emails.get(account_id).map(String::as_str);
    let is_this_account_or_alias = |email_norm: &str| -> bool {
        acct_email.is_some_and(|a| a == email_norm) || self_aliases.contains(email_norm)
    };

    let event_ts = sent_at.timestamp();
    let mut seen: HashSet<String> = HashSet::new();
    let mut dirty: HashSet<(String, String)> = HashSet::new();
    let mut inserted = 0usize;

    let mut upsert_stmt = conn.prepare_cached(
        "INSERT INTO contact_events (
            account_id, message_id, local_message_id, thread_id,
            email_norm, role, weight, event_ts, display_name, is_bulk_signal
         ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, 0)
         ON CONFLICT(account_id, message_id, email_norm, role) DO UPDATE SET
            thread_id = COALESCE(excluded.thread_id, contact_events.thread_id),
            display_name = COALESCE(excluded.display_name, contact_events.display_name)",
    )?;

    for addr in to {
        let Some(email_norm) = normalize_email(&addr.email) else {
            continue;
        };
        if is_this_account_or_alias(&email_norm) || !seen.insert(email_norm.clone()) {
            continue;
        }
        let display_name = sanitize_display_name(addr.name.as_deref(), &email_norm);
        upsert_stmt.execute(params![
            account_id,
            msg_key,
            thread_id,
            &email_norm,
            ContactEventRole::SentTo.as_str(),
            ContactEventRole::SentTo.weight(),
            event_ts,
            display_name,
        ])?;
        dirty.insert((account_id.to_string(), email_norm));
        inserted += 1;
    }

    for addr in cc.iter().chain(bcc.iter()) {
        let Some(email_norm) = normalize_email(&addr.email) else {
            continue;
        };
        if is_this_account_or_alias(&email_norm) || !seen.insert(email_norm.clone()) {
            continue;
        }
        let display_name = sanitize_display_name(addr.name.as_deref(), &email_norm);
        upsert_stmt.execute(params![
            account_id,
            msg_key,
            thread_id,
            &email_norm,
            ContactEventRole::SentCcBcc.as_str(),
            ContactEventRole::SentCcBcc.weight(),
            event_ts,
            display_name,
        ])?;
        dirty.insert((account_id.to_string(), email_norm));
        inserted += 1;
    }

    drop(upsert_stmt);
    recompute_dirty_addresses_conn(conn, &dirty)?;
    Ok(inserted)
}

#[derive(Debug)]
struct RawContactRow {
    account_id: String,
    email_norm: String,
    display_name: Option<String>,
    name_source: ContactNameSource,
    name_seen_at: Option<i64>,
    sent_to_count: i64,
    sent_cc_bcc_count: i64,
    received_from_count: i64,
    co_recipient_count: i64,
    score_weight_ref: f64,
    last_sent_to_at: Option<i64>,
    last_seen_at: Option<i64>,
    is_bulk: bool,
    forgotten: bool,
    source: ContactSource,
}

fn map_raw_contact_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawContactRow> {
    Ok(RawContactRow {
        account_id: row.get(0)?,
        email_norm: row.get(1)?,
        display_name: row.get(2)?,
        name_source: ContactNameSource::parse(&row.get::<_, String>(3)?),
        name_seen_at: row.get(4)?,
        sent_to_count: row.get(5)?,
        sent_cc_bcc_count: row.get(6)?,
        received_from_count: row.get(7)?,
        co_recipient_count: row.get(8)?,
        score_weight_ref: row.get(9)?,
        last_sent_to_at: row.get(10)?,
        last_seen_at: row.get(11)?,
        is_bulk: row.get::<_, i64>(12)? != 0,
        forgotten: row.get::<_, i64>(13)? != 0,
        source: ContactSource::parse(&row.get::<_, String>(14)?),
    })
}

fn account_multiplier(account_id: &str, from_account_id: &str, space_peers: &HashSet<&str>) -> f64 {
    if !from_account_id.is_empty() && account_id == from_account_id {
        CONTACT_MULTIPLIER_FROM_ACCOUNT
    } else if space_peers.contains(account_id) {
        CONTACT_MULTIPLIER_SPACE_PEER
    } else {
        CONTACT_MULTIPLIER_OUTSIDE_SPACE
    }
}

#[allow(clippy::too_many_arguments)]
fn merge_and_rank_rows(
    rows: Vec<RawContactRow>,
    match_tier: ContactMatchTier,
    from_account_id: &str,
    space_peers: &HashSet<&str>,
    account_emails: &HashMap<String, String>,
    excluded_self: &HashSet<String>,
    already_selected: &HashSet<String>,
    now_ts: i64,
) -> Vec<ContactSuggestion> {
    let mut grouped: HashMap<String, Vec<RawContactRow>> = HashMap::new();
    for row in rows {
        if already_selected.contains(&row.email_norm) {
            continue;
        }
        grouped.entry(row.email_norm.clone()).or_default().push(row);
    }

    let mut suggestions: Vec<(bool, ContactSuggestion)> = Vec::with_capacity(grouped.len());
    for (email_norm, acct_rows) in grouped {
        if excluded_self.contains(&email_norm) || is_no_reply_address(&email_norm) {
            continue;
        }

        // If forgotten on any account, exclude globally.
        if acct_rows.iter().any(|r| r.forgotten) {
            continue;
        }

        let total_sent: i64 = acct_rows
            .iter()
            .map(|r| r.sent_to_count + r.sent_cc_bcc_count)
            .sum();
        let any_bulk = acct_rows.iter().any(|r| r.is_bulk);
        // Bulk-only addresses are excluded unless the user has ever sent to them.
        if any_bulk && total_sent == 0 {
            continue;
        }

        let mut total_score = 0.0_f64;
        let mut has_any_signal = false;
        let mut has_mail_history = false;

        // Track best primary account (prefers accounts with actual mail history over zero-history
        // optional rows, then prefers From account, then highest weighted contribution).
        let mut best_primary: Option<(bool, bool, f64, i64, String)> = None;

        // Track best display name: optional contacts source > newest mail name > none.
        let mut best_name: Option<(u8, i64, bool, f64, String)> = None;

        let mut best_source = ContactSource::Mail;
        let mut last_sent_to_at: Option<i64> = None;
        let mut last_seen_at: Option<i64> = None;

        for r in &acct_rows {
            let mail_events = r.sent_to_count
                + r.sent_cc_bcc_count
                + r.received_from_count
                + r.co_recipient_count;
            let row_has_mail = mail_events > 0;
            let row_base_score = if row_has_mail {
                has_any_signal = true;
                has_mail_history = true;
                decayed_score_at(r.score_weight_ref, now_ts)
            } else if r.source.is_optional_source() {
                has_any_signal = true;
                OPTIONAL_SOURCE_ZERO_HISTORY_SCORE
            } else {
                0.0
            };

            if row_base_score <= 0.0 && !row_has_mail && !r.source.is_optional_source() {
                continue;
            }

            let mult = account_multiplier(&r.account_id, from_account_id, space_peers);
            let weighted = row_base_score * mult;
            total_score += weighted;

            if r.source.priority() > best_source.priority() {
                best_source = r.source;
            }
            if let Some(ts) = r.last_sent_to_at {
                last_sent_to_at = Some(last_sent_to_at.map_or(ts, |cur| cur.max(ts)));
            }
            if let Some(ts) = r.last_seen_at {
                last_seen_at = Some(last_seen_at.map_or(ts, |cur| cur.max(ts)));
            }

            let is_from_acct = !from_account_id.is_empty() && r.account_id == from_account_id;
            let primary_candidate = (
                row_has_mail,
                is_from_acct,
                weighted,
                r.last_seen_at.unwrap_or(i64::MIN),
                r.account_id.clone(),
            );
            let replace_primary = match &best_primary {
                None => true,
                Some((cur_has_mail, cur_from, cur_w, cur_seen, cur_id)) => {
                    (
                        primary_candidate.0,
                        primary_candidate.1,
                        primary_candidate.2,
                        primary_candidate.3,
                    )
                        .partial_cmp(&(*cur_has_mail, *cur_from, *cur_w, *cur_seen))
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| cur_id.cmp(&primary_candidate.4))
                        == std::cmp::Ordering::Greater
                }
            };
            if replace_primary {
                best_primary = Some(primary_candidate);
            }

            if let Some(name) = r.display_name.as_ref().filter(|s| !s.trim().is_empty()) {
                let prio = r.name_source.priority();
                let seen_at = r.name_seen_at.unwrap_or(i64::MIN);
                let replace_name = match &best_name {
                    None => true,
                    Some((cur_prio, cur_ts, cur_from, cur_w, _)) => {
                        (prio, seen_at, is_from_acct, weighted)
                            .partial_cmp(&(*cur_prio, *cur_ts, *cur_from, *cur_w))
                            == Some(std::cmp::Ordering::Greater)
                    }
                };
                if replace_name {
                    best_name = Some((prio, seen_at, is_from_acct, weighted, name.clone()));
                }
            }
        }

        if !has_any_signal {
            continue;
        }

        let primary_account_id = best_primary
            .map(|(_, _, _, _, id)| id)
            .unwrap_or_else(|| acct_rows[0].account_id.clone());
        let primary_account_email = account_emails.get(&primary_account_id).cloned();

        suggestions.push((
            has_mail_history,
            ContactSuggestion {
                email: email_norm,
                display_name: best_name.map(|(_, _, _, _, name)| name),
                primary_account_id,
                primary_account_email,
                score: total_score,
                match_tier,
                source: best_source,
                last_sent_to_at,
                last_seen_at,
            },
        ));
    }

    // Contacts with any mail history always rank strictly above zero-history optional contacts.
    suggestions.sort_by(|(a_mail, a), (b_mail, b)| {
        b_mail
            .cmp(a_mail)
            .then_with(|| {
                b.score
                    .partial_cmp(&a.score)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.last_sent_to_at.cmp(&a.last_sent_to_at))
            .then_with(|| b.last_seen_at.cmp(&a.last_seen_at))
            .then_with(|| a.email.cmp(&b.email))
    });

    suggestions.into_iter().map(|(_, s)| s).collect()
}

fn encode_space_peer_list(space_peers: &HashSet<&str>) -> String {
    if space_peers.is_empty() {
        return String::new();
    }
    let mut encoded = String::from("|");
    for peer in space_peers {
        encoded.push_str(peer);
        encoded.push('|');
    }
    encoded
}

const TIER1_FAST_CANDIDATE_LIMIT: usize = 128;

fn query_tier1_single_token_fast_conn(
    conn: &Connection,
    prefix: &str,
    from_account_id: &str,
    space_peers: &HashSet<&str>,
) -> Result<(Vec<RawContactRow>, usize)> {
    let upper = prefix_upper_bound(prefix);
    let peers_encoded = encode_space_peer_list(space_peers);
    let mut out = Vec::new();
    let mut distinct_emails: HashSet<String> = HashSet::new();

    if let Some(upper) = upper {
        let mut stmt = conn.prepare_cached(
            "WITH matched_emails(email_norm) AS (
                 SELECT email_norm FROM contact_addresses
                 WHERE email_norm >= ?1 AND email_norm < ?2
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE first_name_norm IS NOT NULL AND first_name_norm >= ?1 AND first_name_norm < ?2
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE last_name_norm IS NOT NULL AND last_name_norm >= ?1 AND last_name_norm < ?2
             ),
             ranked(email_norm, approx_score) AS (
                 SELECT c.email_norm,
                        SUM(
                            CASE WHEN c.score_weight_ref > 0.0 THEN c.score_weight_ref ELSE 1e-300 END
                            * CASE
                                WHEN ?3 != '' AND c.account_id = ?3 THEN 3.0
                                WHEN ?4 != '' AND instr(?4, '|' || c.account_id || '|') > 0 THEN 1.0
                                ELSE 0.25
                              END
                        ) AS approx_score
                 FROM matched_emails m
                 JOIN contact_addresses c ON c.email_norm = m.email_norm
                 GROUP BY c.email_norm
                 HAVING MAX(c.forgotten) = 0
                    AND (MAX(c.is_bulk) = 0 OR SUM(c.sent_to_count) + SUM(c.sent_cc_bcc_count) > 0)
                 ORDER BY MAX(CASE WHEN c.score_weight_ref > 0.0 THEN 1 ELSE 0 END) DESC,
                          approx_score DESC,
                          c.email_norm ASC
                 LIMIT ?5
             )
             SELECT c.account_id, c.email_norm, c.display_name, c.name_source, c.name_seen_at,
                    c.sent_to_count, c.sent_cc_bcc_count, c.received_from_count, c.co_recipient_count,
                    c.score_weight_ref, c.last_sent_to_at, c.last_seen_at, c.is_bulk, c.forgotten, c.source
             FROM ranked r
             JOIN contact_addresses c ON c.email_norm = r.email_norm",
        )?;
        let rows = stmt.query_map(
            params![
                prefix,
                upper,
                from_account_id,
                peers_encoded,
                TIER1_FAST_CANDIDATE_LIMIT as i64
            ],
            map_raw_contact_row,
        )?;
        for row in rows {
            let r = row?;
            distinct_emails.insert(r.email_norm.clone());
            out.push(r);
        }
    } else {
        let mut stmt = conn.prepare_cached(
            "WITH matched_emails(email_norm) AS (
                 SELECT email_norm FROM contact_addresses
                 WHERE email_norm >= ?1
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE first_name_norm IS NOT NULL AND first_name_norm >= ?1
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE last_name_norm IS NOT NULL AND last_name_norm >= ?1
             ),
             ranked(email_norm, approx_score) AS (
                 SELECT c.email_norm,
                        SUM(
                            CASE WHEN c.score_weight_ref > 0.0 THEN c.score_weight_ref ELSE 1e-300 END
                            * CASE
                                WHEN ?2 != '' AND c.account_id = ?2 THEN 3.0
                                WHEN ?3 != '' AND instr(?3, '|' || c.account_id || '|') > 0 THEN 1.0
                                ELSE 0.25
                              END
                        ) AS approx_score
                 FROM matched_emails m
                 JOIN contact_addresses c ON c.email_norm = m.email_norm
                 GROUP BY c.email_norm
                 HAVING MAX(c.forgotten) = 0
                    AND (MAX(c.is_bulk) = 0 OR SUM(c.sent_to_count) + SUM(c.sent_cc_bcc_count) > 0)
                 ORDER BY MAX(CASE WHEN c.score_weight_ref > 0.0 THEN 1 ELSE 0 END) DESC,
                          approx_score DESC,
                          c.email_norm ASC
                 LIMIT ?4
             )
             SELECT c.account_id, c.email_norm, c.display_name, c.name_source, c.name_seen_at,
                    c.sent_to_count, c.sent_cc_bcc_count, c.received_from_count, c.co_recipient_count,
                    c.score_weight_ref, c.last_sent_to_at, c.last_seen_at, c.is_bulk, c.forgotten, c.source
             FROM ranked r
             JOIN contact_addresses c ON c.email_norm = r.email_norm",
        )?;
        let rows = stmt.query_map(
            params![
                prefix,
                from_account_id,
                peers_encoded,
                TIER1_FAST_CANDIDATE_LIMIT as i64
            ],
            map_raw_contact_row,
        )?;
        for row in rows {
            let r = row?;
            distinct_emails.insert(r.email_norm.clone());
            out.push(r);
        }
    }
    Ok((out, distinct_emails.len()))
}

fn query_tier1_single_token_full_conn(
    conn: &Connection,
    prefix: &str,
) -> Result<Vec<RawContactRow>> {
    let upper = prefix_upper_bound(prefix);
    let mut out = Vec::new();
    if let Some(upper) = upper {
        let mut stmt = conn.prepare_cached(
            "WITH matched_emails(email_norm) AS (
                 SELECT email_norm FROM contact_addresses
                 WHERE email_norm >= ?1 AND email_norm < ?2
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE first_name_norm IS NOT NULL AND first_name_norm >= ?1 AND first_name_norm < ?2
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE last_name_norm IS NOT NULL AND last_name_norm >= ?1 AND last_name_norm < ?2
             )
             SELECT c.account_id, c.email_norm, c.display_name, c.name_source, c.name_seen_at,
                    c.sent_to_count, c.sent_cc_bcc_count, c.received_from_count, c.co_recipient_count,
                    c.score_weight_ref, c.last_sent_to_at, c.last_seen_at, c.is_bulk, c.forgotten, c.source
             FROM matched_emails m
             JOIN contact_addresses c ON c.email_norm = m.email_norm",
        )?;
        let rows = stmt.query_map(params![prefix, upper], map_raw_contact_row)?;
        for row in rows {
            out.push(row?);
        }
    } else {
        let mut stmt = conn.prepare_cached(
            "WITH matched_emails(email_norm) AS (
                 SELECT email_norm FROM contact_addresses
                 WHERE email_norm >= ?1
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE first_name_norm IS NOT NULL AND first_name_norm >= ?1
                 UNION
                 SELECT email_norm FROM contact_addresses
                 WHERE last_name_norm IS NOT NULL AND last_name_norm >= ?1
             )
             SELECT c.account_id, c.email_norm, c.display_name, c.name_source, c.name_seen_at,
                    c.sent_to_count, c.sent_cc_bcc_count, c.received_from_count, c.co_recipient_count,
                    c.score_weight_ref, c.last_sent_to_at, c.last_seen_at, c.is_bulk, c.forgotten, c.source
             FROM matched_emails m
             JOIN contact_addresses c ON c.email_norm = m.email_norm",
        )?;
        let rows = stmt.query_map(params![prefix], map_raw_contact_row)?;
        for row in rows {
            out.push(row?);
        }
    }
    Ok(out)
}

fn query_tier1_multi_token_conn(
    conn: &Connection,
    tokens: &[&str],
    from_account_id: &str,
    space_peers: &HashSet<&str>,
) -> Result<Vec<RawContactRow>> {
    let first_tok = tokens[0];
    let last_tok = tokens[tokens.len() - 1];
    let full_query = tokens.join(" ");
    let peers_encoded = encode_space_peer_list(space_peers);

    let Some(first_upper) = prefix_upper_bound(first_tok) else {
        return Ok(Vec::new());
    };
    let Some(last_upper) = prefix_upper_bound(last_tok) else {
        return Ok(Vec::new());
    };
    let full_upper =
        prefix_upper_bound(&full_query).unwrap_or_else(|| format!("{full_query}\u{10FFFF}"));

    let mut stmt = conn.prepare_cached(
        "WITH matched_emails(email_norm) AS (
             SELECT email_norm FROM contact_addresses
             WHERE first_name_norm IS NOT NULL
               AND first_name_norm >= ?1 AND first_name_norm < ?2
               AND last_name_norm IS NOT NULL
               AND last_name_norm >= ?3 AND last_name_norm < ?4
             UNION
             SELECT email_norm FROM contact_addresses
             WHERE first_name_norm IS NOT NULL
               AND first_name_norm >= ?1 AND first_name_norm < ?2
               AND display_name IS NOT NULL
               AND lower(display_name) >= ?5 AND lower(display_name) < ?6
         ),
         ranked(email_norm, approx_score) AS (
             SELECT c.email_norm,
                    SUM(
                        CASE WHEN c.score_weight_ref > 0.0 THEN c.score_weight_ref ELSE 1e-300 END
                        * CASE
                            WHEN ?7 != '' AND c.account_id = ?7 THEN 3.0
                            WHEN ?8 != '' AND instr(?8, '|' || c.account_id || '|') > 0 THEN 1.0
                            ELSE 0.25
                          END
                    ) AS approx_score
             FROM matched_emails m
             JOIN contact_addresses c ON c.email_norm = m.email_norm
             GROUP BY c.email_norm
             HAVING MAX(c.forgotten) = 0
                AND (MAX(c.is_bulk) = 0 OR SUM(c.sent_to_count) + SUM(c.sent_cc_bcc_count) > 0)
             ORDER BY MAX(CASE WHEN c.score_weight_ref > 0.0 THEN 1 ELSE 0 END) DESC,
                      approx_score DESC,
                      c.email_norm ASC
             LIMIT ?9
         )
         SELECT c.account_id, c.email_norm, c.display_name, c.name_source, c.name_seen_at,
                c.sent_to_count, c.sent_cc_bcc_count, c.received_from_count, c.co_recipient_count,
                c.score_weight_ref, c.last_sent_to_at, c.last_seen_at, c.is_bulk, c.forgotten, c.source
         FROM ranked r
         JOIN contact_addresses c ON c.email_norm = r.email_norm",
    )?;
    let rows = stmt.query_map(
        params![
            first_tok,
            first_upper,
            last_tok,
            last_upper,
            &full_query,
            full_upper,
            from_account_id,
            peers_encoded,
            TIER1_FAST_CANDIDATE_LIMIT as i64
        ],
        map_raw_contact_row,
    )?;
    let mut candidates = Vec::new();
    for row in rows {
        candidates.push(row?);
    }

    let mut matching_emails: HashSet<String> = HashSet::new();
    for row in &candidates {
        if let Some(dn) = row.display_name.as_deref() {
            let lower = dn.to_lowercase();
            let (first, last) = extract_name_tokens(dn);
            let matches_full = lower.starts_with(&full_query);
            let matches_first_last = first.as_deref().is_some_and(|f| f.starts_with(first_tok))
                && last.as_deref().is_some_and(|l| l.starts_with(last_tok));
            if matches_full || matches_first_last {
                matching_emails.insert(row.email_norm.clone());
            }
        }
    }

    Ok(candidates
        .into_iter()
        .filter(|r| matching_emails.contains(&r.email_norm))
        .collect())
}

fn query_tier2_substring_conn(
    conn: &Connection,
    needle: &str,
    from_account_id: &str,
    space_peers: &HashSet<&str>,
    needed: usize,
) -> Result<Vec<RawContactRow>> {
    if needed == 0 {
        return Ok(Vec::new());
    }

    let peers_encoded = encode_space_peer_list(space_peers);
    let candidate_limit = (needed * 8).clamp(64, TIER1_FAST_CANDIDATE_LIMIT) as i64;

    // Scan ONLY the covering index `idx_contact_addresses_email_norm` inside SQLite C code
    // to score, filter, and pick top candidate `email_norm`s before reading full table rows.
    let mut stmt = conn.prepare_cached(
        "WITH sub_ranked(email_norm, approx_score) AS (
             SELECT email_norm,
                    SUM(
                        CASE WHEN score_weight_ref > 0.0 THEN score_weight_ref ELSE 1e-300 END
                        * CASE
                            WHEN ?2 != '' AND account_id = ?2 THEN 3.0
                            WHEN ?3 != '' AND instr(?3, '|' || account_id || '|') > 0 THEN 1.0
                            ELSE 0.25
                          END
                    ) AS approx_score
             FROM contact_addresses
             WHERE instr(email_norm, ?1) > 0
             GROUP BY email_norm
             HAVING MAX(forgotten) = 0
                AND (MAX(is_bulk) = 0 OR SUM(sent_to_count) + SUM(sent_cc_bcc_count) > 0)
             ORDER BY MAX(CASE WHEN score_weight_ref > 0.0 THEN 1 ELSE 0 END) DESC,
                      approx_score DESC,
                      email_norm ASC
             LIMIT ?4
         )
         SELECT c.account_id, c.email_norm, c.display_name, c.name_source, c.name_seen_at,
                c.sent_to_count, c.sent_cc_bcc_count, c.received_from_count, c.co_recipient_count,
                c.score_weight_ref, c.last_sent_to_at, c.last_seen_at, c.is_bulk, c.forgotten, c.source
         FROM sub_ranked r
         JOIN contact_addresses c ON c.email_norm = r.email_norm",
    )?;
    let rows = stmt.query_map(
        params![needle, from_account_id, peers_encoded, candidate_limit],
        map_raw_contact_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

impl Database {
    /// Returns persisted declared self aliases from `app_metadata`.
    pub fn get_contact_self_aliases(&self) -> Result<Vec<String>> {
        self.with_connection(load_contact_self_aliases_conn)
    }

    /// Saves declared self aliases in `app_metadata` so indexing and queries exclude them.
    pub fn set_contact_self_aliases(&self, aliases: &[String]) -> Result<Vec<String>> {
        self.with_connection(|conn| save_contact_self_aliases_conn(conn, aliases))
    }

    /// Indexes all messages in `thread_ids` (skipping drafts, spam, and trash; subtracting events
    /// if a thread became spam/trashed).
    pub fn index_contact_threads(&self, thread_ids: &[String]) -> Result<usize> {
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count = index_threads_conn(&tx, thread_ids)?;
            tx.commit()?;
            Ok(count)
        })
    }

    /// Subtracts `contact_events` for deleted threads and recomputes affected `contact_addresses`.
    pub fn subtract_contact_threads(&self, deleted_ids: &[String]) -> Result<usize> {
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count = subtract_deleted_threads_conn(&tx, deleted_ids)?;
            tx.commit()?;
            Ok(count)
        })
    }

    /// Records a successfully sent message immediately into the local contact index.
    #[allow(clippy::too_many_arguments)]
    pub fn index_sent_message_contacts(
        &self,
        account_id: &str,
        provider_message_id: &str,
        thread_id: Option<&str>,
        to: &[EmailAddress],
        cc: &[EmailAddress],
        bcc: &[EmailAddress],
        sent_at: DateTime<Utc>,
    ) -> Result<usize> {
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count = index_sent_message_conn(
                &tx,
                account_id,
                provider_message_id,
                thread_id,
                to,
                cc,
                bcc,
                sent_at,
            )?;
            tx.commit()?;
            Ok(count)
        })
    }

    /// Processes the next batch (up to `batch_size`, default 500) of stored local `messages`
    /// ordered by `rowid ASC` for `account_id`, persisting progress in `contact_index_state`.
    pub fn run_contact_backfill_batch(
        &self,
        account_id: &str,
        batch_size: usize,
    ) -> Result<BackfillBatchResult> {
        let effective_batch = batch_size.max(1);
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;

            let state_row: Option<(i64, bool, i64)> = tx
                .query_row(
                    "SELECT last_indexed_rowid, backfill_complete, indexed_message_count
                     FROM contact_index_state
                     WHERE account_id = ?1",
                    params![account_id],
                    |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0, row.get(2)?)),
                )
                .optional()?;

            let (cursor_rowid, already_complete, prev_count) =
                state_row.unwrap_or((0, false, 0));

            if already_complete {
                tx.commit()?;
                return Ok(BackfillBatchResult {
                    account_id: account_id.to_string(),
                    scanned_messages: 0,
                    indexed_messages: 0,
                    last_indexed_rowid: cursor_rowid,
                    backfill_complete: true,
                });
            }

            let account_emails = load_account_email_map_conn(&tx)?;
            let acct_email = account_emails.get(account_id).map(String::as_str);
            let self_aliases: HashSet<String> =
                load_contact_self_aliases_conn(&tx)?.into_iter().collect();

            let mut stmt = tx.prepare(
                "SELECT m.rowid, m.id, m.thread_id, m.account_id, m.provider_message_id,
                        m.from_json, m.to_json, m.cc_json, m.bcc_json, m.sent_at, m.created_at,
                        m.is_draft, m.headers_json,
                        (
                            t.is_trashed != 0
                            OR COALESCE(t.category_id, '') = ?3
                            OR EXISTS (
                                SELECT 1 FROM thread_labels tl
                                JOIN labels l ON l.id = tl.label_id
                                WHERE tl.thread_id = t.id
                                  AND UPPER(l.provider_label_id) IN (?4, 'TRASH')
                            )
                        ) AS thread_excluded,
                        EXISTS (
                            SELECT 1 FROM message_labels ml
                            JOIN labels l ON l.id = ml.label_id
                            WHERE ml.message_id = m.id
                              AND UPPER(l.provider_label_id) IN (?4, 'TRASH', 'DRAFT')
                        ) AS msg_excluded
                 FROM messages m
                 JOIN threads t ON t.id = m.thread_id
                 WHERE m.account_id = ?1
                   AND m.rowid > ?2
                 ORDER BY m.rowid ASC
                 LIMIT ?5",
            )?;

            let rows = stmt.query_map(
                params![
                    account_id,
                    cursor_rowid,
                    SPAM_CATEGORY_ID,
                    GMAIL_SPAM_LABEL,
                    effective_batch as i64
                ],
                |row| {
                    Ok(MessageForIndex {
                        rowid: row.get(0)?,
                        local_message_id: row.get(1)?,
                        thread_id: row.get(2)?,
                        account_id: row.get(3)?,
                        provider_message_id: row.get(4)?,
                        from_json: row.get(5)?,
                        to_json: row.get(6)?,
                        cc_json: row.get(7)?,
                        bcc_json: row.get(8)?,
                        sent_at: row.get(9)?,
                        created_at: row.get(10)?,
                        is_draft: row.get::<_, i64>(11)? != 0,
                        headers_json: row.get(12)?,
                        thread_is_excluded: row.get::<_, i64>(13)? != 0,
                        msg_has_excluded_label: row.get::<_, i64>(14)? != 0,
                    })
                },
            )?;

            let mut batch = Vec::new();
            for row in rows {
                batch.push(row?);
            }
            drop(stmt);

            let scanned = batch.len();
            let mut max_rowid = cursor_rowid;
            let mut indexed = 0usize;
            let mut dirty: HashSet<(String, String)> = HashSet::new();

            for msg in &batch {
                if msg.rowid > max_rowid {
                    max_rowid = msg.rowid;
                }
                if upsert_message_events_conn(&tx, msg, acct_email, &self_aliases, &mut dirty)? {
                    indexed += 1;
                }
            }

            recompute_dirty_addresses_conn(&tx, &dirty)?;

            let backfill_complete = scanned < effective_batch;
            let new_count = prev_count + indexed as i64;
            let now_ts = Utc::now().timestamp();

            tx.execute(
                "INSERT INTO contact_index_state (
                    account_id, last_indexed_rowid, backfill_complete, indexed_message_count, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(account_id) DO UPDATE SET
                    last_indexed_rowid = excluded.last_indexed_rowid,
                    backfill_complete = excluded.backfill_complete,
                    indexed_message_count = excluded.indexed_message_count,
                    updated_at = excluded.updated_at",
                params![
                    account_id,
                    max_rowid,
                    if backfill_complete { 1 } else { 0 },
                    new_count,
                    now_ts,
                ],
            )?;

            tx.commit()?;

            Ok(BackfillBatchResult {
                account_id: account_id.to_string(),
                scanned_messages: scanned,
                indexed_messages: indexed,
                last_indexed_rowid: max_rowid,
                backfill_complete,
            })
        })
    }

    /// Runs resumable backfill to completion for all accounts in batches of `batch_size`.
    pub fn run_contact_backfill_to_completion(
        &self,
        batch_size: usize,
    ) -> Result<Vec<ContactIndexState>> {
        let accounts = self.list_accounts()?;
        for account in accounts {
            loop {
                let res = self.run_contact_backfill_batch(&account.id, batch_size)?;
                if res.backfill_complete || res.scanned_messages == 0 {
                    break;
                }
            }
        }
        self.list_contact_index_states()
    }

    /// Resets the backfill cursor for `account_id` to 0 so a full idempotent re-scan can run.
    pub fn reset_contact_backfill_cursor(&self, account_id: &str) -> Result<()> {
        let now_ts = Utc::now().timestamp();
        self.with_connection(|conn| {
            conn.execute(
                "INSERT INTO contact_index_state (
                    account_id, last_indexed_rowid, backfill_complete, indexed_message_count, updated_at
                 ) VALUES (?1, 0, 0, 0, ?2)
                 ON CONFLICT(account_id) DO UPDATE SET
                    last_indexed_rowid = 0,
                    backfill_complete = 0,
                    updated_at = excluded.updated_at",
                params![account_id, now_ts],
            )?;
            Ok(())
        })
    }

    /// Lists backfill status per account.
    pub fn list_contact_index_states(&self) -> Result<Vec<ContactIndexState>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT account_id, last_indexed_rowid, backfill_complete, indexed_message_count, updated_at
                 FROM contact_index_state
                 ORDER BY account_id ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(ContactIndexState {
                    account_id: row.get(0)?,
                    last_indexed_rowid: row.get(1)?,
                    backfill_complete: row.get::<_, i64>(2)? != 0,
                    indexed_message_count: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
    }

    /// Marks `email` as forgotten across all accounts so it never appears in autocomplete
    /// suggestions until restored. Returns `true` if at least one row was marked forgotten.
    pub fn forget_contact_address(&self, email: &str) -> Result<bool> {
        let Some(email_norm) = normalize_email(email) else {
            return Ok(false);
        };
        self.with_connection(|conn| {
            let updated = conn.execute(
                "UPDATE contact_addresses SET forgotten = 1 WHERE email_norm = ?1",
                params![email_norm],
            )?;
            Ok(updated > 0)
        })
    }

    /// Marks `email` as forgotten for `account_id` (creating a forgotten tombstone if absent)
    /// and across any other accounts that already hold `email`.
    pub fn forget_contact_address_for_account(
        &self,
        account_id: &str,
        email: &str,
    ) -> Result<bool> {
        let Some(email_norm) = normalize_email(email) else {
            return Ok(false);
        };
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO contact_addresses (account_id, email_norm, forgotten, source)
                 VALUES (?1, ?2, 1, 'mail')
                 ON CONFLICT(account_id, email_norm) DO UPDATE SET forgotten = 1",
                params![account_id, &email_norm],
            )?;
            tx.execute(
                "UPDATE contact_addresses SET forgotten = 1 WHERE email_norm = ?1",
                params![&email_norm],
            )?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Restores a previously forgotten email address across all accounts.
    /// Zero-event mail tombstones are removed cleanly; real contacts immediately become suggestible.
    pub fn restore_contact_address(&self, email: &str) -> Result<bool> {
        let Some(email_norm) = normalize_email(email) else {
            return Ok(false);
        };
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let updated = tx.execute(
                "UPDATE contact_addresses SET forgotten = 0 WHERE email_norm = ?1 AND forgotten = 1",
                params![&email_norm],
            )?;
            tx.execute(
                "DELETE FROM contact_addresses
                 WHERE email_norm = ?1
                   AND forgotten = 0
                   AND source = 'mail'
                   AND sent_to_count = 0
                   AND sent_cc_bcc_count = 0
                   AND received_from_count = 0
                   AND co_recipient_count = 0",
                params![&email_norm],
            )?;
            tx.commit()?;
            Ok(updated > 0)
        })
    }

    /// Lists all forgotten contact addresses (merged across accounts) for Settings → Contacts.
    pub fn list_forgotten_contacts(&self) -> Result<Vec<ForgottenContact>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT account_id, email_norm, display_name, name_source, name_seen_at, last_seen_at
                 FROM contact_addresses
                 WHERE forgotten = 1
                 ORDER BY email_norm ASC, account_id ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    ContactNameSource::parse(&row.get::<_, String>(3)?),
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                ))
            })?;

            let mut grouped: Vec<ForgottenContact> = Vec::new();
            let mut cur_name_rank: (u8, i64) = (0, i64::MIN);

            for row in rows {
                let (account_id, email_norm, display_name, name_source, name_seen_at, last_seen_at) =
                    row?;
                if grouped.last().is_some_and(|g| g.email == email_norm) {
                    let entry = grouped.last_mut().expect("last checked");
                    entry.account_ids.push(account_id);
                    if let Some(ts) = last_seen_at {
                        entry.last_seen_at =
                            Some(entry.last_seen_at.map_or(ts, |cur| cur.max(ts)));
                    }
                    if let Some(name) = display_name.filter(|s| !s.trim().is_empty()) {
                        let rank = (name_source.priority(), name_seen_at.unwrap_or(i64::MIN));
                        if entry.display_name.is_none() || rank > cur_name_rank {
                            entry.display_name = Some(name);
                            cur_name_rank = rank;
                        }
                    }
                } else {
                    cur_name_rank = (name_source.priority(), name_seen_at.unwrap_or(i64::MIN));
                    grouped.push(ForgottenContact {
                        email: email_norm,
                        display_name: display_name.filter(|s| !s.trim().is_empty()),
                        account_ids: vec![account_id],
                        last_seen_at,
                    });
                }
            }
            Ok(grouped)
        })
    }

    /// Queries the local contact index for recipient autocomplete suggestions.
    ///
    /// Rules:
    /// - Empty/whitespace query returns an empty list immediately.
    /// - Tier 1: prefix match on first name token, last name token, or email address.
    /// - Tier 2: substring match on email address (only consulted if Tier 1 yields < `limit`).
    /// - Within each tier, sorted by `final = 3.0 * From + 1.0 * SpacePeer + 0.25 * Outside`.
    /// - Merges same-address rows across accounts, carrying the best display name.
    /// - Excludes no-reply, bulk-only (except written-to), spam-only, forgotten, and all
    ///   self account addresses + declared aliases.
    /// - Returns at most `min(limit, 8)` suggestions.
    /// - Performs zero network calls and writes zero `network_log` entries.
    pub fn search_contacts(&self, req: &ContactSearchRequest) -> Result<Vec<ContactSuggestion>> {
        let query_norm = req.query.trim().to_lowercase();
        if query_norm.is_empty() {
            return Ok(Vec::new());
        }

        let limit = req
            .limit
            .unwrap_or(DEFAULT_CONTACT_SEARCH_LIMIT)
            .clamp(1, MAX_CONTACT_SEARCH_LIMIT);
        let now_ts = req.now_ts.unwrap_or_else(|| Utc::now().timestamp());
        let from_account_id = req.from_account_id.trim();

        let space_peers: HashSet<&str> = req
            .space_account_ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && *s != from_account_id)
            .collect();

        self.with_connection(|conn| {
            let account_emails = load_account_email_map_conn(conn)?;
            let mut excluded_self: HashSet<String> = account_emails.values().cloned().collect();
            for alias in load_contact_self_aliases_conn(conn)? {
                excluded_self.insert(alias);
            }
            for raw_alias in &req.self_aliases {
                if let Some(norm) = normalize_email(raw_alias) {
                    excluded_self.insert(norm);
                }
            }

            let tokens: Vec<&str> = query_norm.split_whitespace().collect();
            let empty_selected = HashSet::new();
            let mut results = if tokens.len() <= 1 {
                let (fast_rows, fast_distinct) = query_tier1_single_token_fast_conn(
                    conn,
                    &query_norm,
                    from_account_id,
                    &space_peers,
                )?;
                let fast_merged = merge_and_rank_rows(
                    fast_rows,
                    ContactMatchTier::Prefix,
                    from_account_id,
                    &space_peers,
                    &account_emails,
                    &excluded_self,
                    &empty_selected,
                    now_ts,
                );
                if fast_merged.len() < limit && fast_distinct >= TIER1_FAST_CANDIDATE_LIMIT {
                    let full_rows = query_tier1_single_token_full_conn(conn, &query_norm)?;
                    merge_and_rank_rows(
                        full_rows,
                        ContactMatchTier::Prefix,
                        from_account_id,
                        &space_peers,
                        &account_emails,
                        &excluded_self,
                        &empty_selected,
                        now_ts,
                    )
                } else {
                    fast_merged
                }
            } else {
                let tier1_rows =
                    query_tier1_multi_token_conn(conn, &tokens, from_account_id, &space_peers)?;
                merge_and_rank_rows(
                    tier1_rows,
                    ContactMatchTier::Prefix,
                    from_account_id,
                    &space_peers,
                    &account_emails,
                    &excluded_self,
                    &empty_selected,
                    now_ts,
                )
            };

            if results.len() >= limit {
                results.truncate(limit);
                return Ok(results);
            }

            // Tier 2: substring on email_norm (only for single-token queries without spaces,
            // since normalized email addresses never contain whitespace).
            if tokens.len() <= 1 {
                let already_selected: HashSet<String> =
                    results.iter().map(|s| s.email.clone()).collect();
                let needed = limit - results.len();
                let tier2_rows = query_tier2_substring_conn(
                    conn,
                    &query_norm,
                    from_account_id,
                    &space_peers,
                    needed,
                )?;
                let mut tier2 = merge_and_rank_rows(
                    tier2_rows,
                    ContactMatchTier::Substring,
                    from_account_id,
                    &space_peers,
                    &account_emails,
                    &excluded_self,
                    &already_selected,
                    now_ts,
                );
                tier2.truncate(needed);
                results.extend(tier2);
            }

            results.truncate(limit);
            Ok(results)
        })
    }

    /// Replaces all rows for optional `source` (`contacts`, `people`, or `carddav`) across
    /// `account_ids` with the normalized entries from `cards`.
    ///
    /// - Multi-address cards share the card's display name as separate `(account_id, email_norm)` rows.
    /// - Preserves existing mail event counts, decayed scores, `is_bulk`, and `forgotten` flags.
    /// - Removes stale optional-source rows no longer present in `cards`, restoring any underlying
    ///   mail-learned rows from `contact_events`.
    /// - Returns the number of distinct valid email addresses present in `cards`.
    pub fn replace_optional_contacts(
        &self,
        source: ContactSource,
        account_ids: &[String],
        cards: &[OptionalContactCard],
        synced_at_ts: i64,
    ) -> Result<usize> {
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count =
                replace_optional_contacts_conn(&tx, source, account_ids, cards, synced_at_ts)?;
            tx.commit()?;
            Ok(count)
        })
    }

    /// Deletes all rows contributed by optional `source` (optionally scoped to one `account_id`).
    ///
    /// Rows with no mail history are deleted completely; rows that also have `contact_events` are
    /// cleanly recomputed back to `source = 'mail'` (preserving `forgotten`).
    /// Returns the number of distinct email addresses cleaned up.
    pub fn delete_optional_contact_source(
        &self,
        source: ContactSource,
        account_id: Option<&str>,
    ) -> Result<usize> {
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count = delete_optional_contact_source_conn(&tx, source, account_id)?;
            tx.commit()?;
            Ok(count)
        })
    }

    /// Counts distinct normalized email addresses currently stored with `source` (optionally
    /// scoped to one `account_id`).
    pub fn count_optional_source_contacts(
        &self,
        source: ContactSource,
        account_id: Option<&str>,
    ) -> Result<usize> {
        self.with_connection(|conn| count_optional_source_contacts_conn(conn, source, account_id))
    }
}

fn require_optional_source(source: ContactSource) -> Result<()> {
    if !source.is_optional_source() {
        return Err(HearthError::Config(
            "contact source must be an optional source (contacts, people, or carddav)".to_string(),
        ));
    }
    Ok(())
}

fn has_mail_events_conn(conn: &Connection, account_id: &str, email_norm: &str) -> Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM contact_events WHERE account_id = ?1 AND email_norm = ?2 LIMIT 1",
            params![account_id, email_norm],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn cleanup_optional_contact_entry_conn(
    conn: &Connection,
    account_id: &str,
    email_norm: &str,
    source: ContactSource,
    was_forgotten: bool,
) -> Result<()> {
    let source_str = source.as_str();
    let name_source_str = ContactNameSource::from_contact_source(source).as_str();

    conn.execute(
        "DELETE FROM contact_addresses
         WHERE account_id = ?1 AND email_norm = ?2 AND source = ?3",
        params![account_id, email_norm, source_str],
    )?;
    conn.execute(
        "UPDATE contact_addresses
         SET display_name = NULL,
             first_name_norm = NULL,
             last_name_norm = NULL,
             name_source = 'none',
             name_seen_at = NULL
         WHERE account_id = ?1 AND email_norm = ?2 AND name_source = ?3",
        params![account_id, email_norm, name_source_str],
    )?;

    if has_mail_events_conn(conn, account_id, email_norm)? {
        recompute_contact_address_conn(conn, account_id, email_norm)?;
        if was_forgotten {
            conn.execute(
                "UPDATE contact_addresses SET forgotten = 1
                 WHERE account_id = ?1 AND email_norm = ?2",
                params![account_id, email_norm],
            )?;
        }
    }
    Ok(())
}

/// Replaces optional-source rows for `account_ids` inside an active SQLite connection/transaction.
pub fn replace_optional_contacts_conn(
    conn: &Connection,
    source: ContactSource,
    account_ids: &[String],
    cards: &[OptionalContactCard],
    synced_at_ts: i64,
) -> Result<usize> {
    require_optional_source(source)?;

    let mut deduped: HashMap<String, Option<String>> = HashMap::new();
    for card in cards {
        for raw_email in &card.emails {
            let Some(email_norm) = normalize_email(raw_email) else {
                continue;
            };
            let clean_name = sanitize_display_name(card.display_name.as_deref(), &email_norm);
            deduped
                .entry(email_norm)
                .and_modify(|existing_name| {
                    if existing_name.is_none() && clean_name.is_some() {
                        *existing_name = clean_name.clone();
                    }
                })
                .or_insert(clean_name);
        }
    }

    if account_ids.is_empty() {
        return Ok(0);
    }

    let source_str = source.as_str();
    let incoming_name_source = ContactNameSource::from_contact_source(source);
    let incoming_name_source_str = incoming_name_source.as_str();

    let mut unique_accounts: Vec<&str> = Vec::new();
    let mut seen_accts: HashSet<&str> = HashSet::new();
    for id in account_ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() && seen_accts.insert(trimmed) {
            unique_accounts.push(trimmed);
        }
    }

    for account_id in unique_accounts {
        let mut prev_rows: Vec<(String, bool)> = Vec::new();
        {
            let mut prev_stmt = conn.prepare_cached(
                "SELECT email_norm, forgotten FROM contact_addresses
                 WHERE account_id = ?1 AND (source = ?2 OR name_source = ?3)",
            )?;
            let rows = prev_stmt.query_map(
                params![account_id, source_str, incoming_name_source_str],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0)),
            )?;
            for row in rows {
                prev_rows.push(row?);
            }
        }

        for (email_norm, incoming_name) in &deduped {
            let existing: Option<ExistingContactMeta> = conn
                .query_row(
                    "SELECT display_name, name_source, name_seen_at, forgotten, source
                     FROM contact_addresses
                     WHERE account_id = ?1 AND email_norm = ?2",
                    params![account_id, email_norm],
                    |row| {
                        Ok(ExistingContactMeta {
                            display_name: row.get(0)?,
                            name_source: row.get(1)?,
                            name_seen_at: row.get(2)?,
                            forgotten: row.get::<_, i64>(3)? != 0,
                            source: row.get(4)?,
                        })
                    },
                )
                .optional()?;

            match existing {
                None => {
                    let (first_name_norm, last_name_norm) = incoming_name
                        .as_deref()
                        .map(extract_name_tokens)
                        .unwrap_or((None, None));
                    let (ns_str, ns_ts) = if incoming_name.is_some() {
                        (incoming_name_source_str, Some(synced_at_ts))
                    } else {
                        (ContactNameSource::None.as_str(), None)
                    };
                    conn.execute(
                        "INSERT INTO contact_addresses (
                            account_id, email_norm, display_name, first_name_norm, last_name_norm,
                            name_source, name_seen_at,
                            sent_to_count, sent_cc_bcc_count, received_from_count, co_recipient_count,
                            score_weight_ref, last_sent_to_at, last_seen_at,
                            is_bulk, forgotten, source
                         ) VALUES (
                            ?1, ?2, ?3, ?4, ?5,
                            ?6, ?7,
                            0, 0, 0, 0,
                            0.0, NULL, NULL,
                            0, 0, ?8
                         )",
                        params![
                            account_id,
                            email_norm,
                            incoming_name,
                            first_name_norm,
                            last_name_norm,
                            ns_str,
                            ns_ts,
                            source_str,
                        ],
                    )?;
                }
                Some(meta) => {
                    let existing_source = ContactSource::parse(&meta.source);
                    let existing_name_source = ContactNameSource::parse(&meta.name_source);
                    let next_source = if source.priority() >= existing_source.priority() {
                        source
                    } else {
                        existing_source
                    };
                    let existing_has_name = meta
                        .display_name
                        .as_deref()
                        .is_some_and(|s| !s.trim().is_empty());

                    let mut need_recompute_name = false;
                    let (final_name, final_ns, final_ns_ts) = if let Some(name) = incoming_name {
                        if incoming_name_source.priority() >= existing_name_source.priority()
                            || !existing_has_name
                        {
                            (Some(name.clone()), incoming_name_source, Some(synced_at_ts))
                        } else {
                            (meta.display_name, existing_name_source, meta.name_seen_at)
                        }
                    } else if existing_name_source == incoming_name_source {
                        need_recompute_name = true;
                        (None, ContactNameSource::None, None)
                    } else {
                        (meta.display_name, existing_name_source, meta.name_seen_at)
                    };

                    let (first_name_norm, last_name_norm) = final_name
                        .as_deref()
                        .map(extract_name_tokens)
                        .unwrap_or((None, None));

                    conn.execute(
                        "UPDATE contact_addresses
                         SET display_name = ?3,
                             first_name_norm = ?4,
                             last_name_norm = ?5,
                             name_source = ?6,
                             name_seen_at = ?7,
                             source = ?8
                         WHERE account_id = ?1 AND email_norm = ?2",
                        params![
                            account_id,
                            email_norm,
                            final_name,
                            first_name_norm,
                            last_name_norm,
                            final_ns.as_str(),
                            final_ns_ts,
                            next_source.as_str(),
                        ],
                    )?;

                    if need_recompute_name && has_mail_events_conn(conn, account_id, email_norm)? {
                        recompute_contact_address_conn(conn, account_id, email_norm)?;
                    }
                }
            }
        }

        // Remove stale entries that were previously imported from this source but are no longer
        // present in `cards`.
        for (prev_email, was_forgotten) in prev_rows {
            if !deduped.contains_key(&prev_email) {
                cleanup_optional_contact_entry_conn(
                    conn,
                    account_id,
                    &prev_email,
                    source,
                    was_forgotten,
                )?;
            }
        }
    }

    Ok(deduped.len())
}

/// Deletes all rows contributed by optional `source` (optionally scoped to one `account_id`)
/// inside an active SQLite connection/transaction.
pub fn delete_optional_contact_source_conn(
    conn: &Connection,
    source: ContactSource,
    account_id: Option<&str>,
) -> Result<usize> {
    require_optional_source(source)?;
    let source_str = source.as_str();
    let name_source_str = ContactNameSource::from_contact_source(source).as_str();

    let mut affected: Vec<(String, String, bool)> = Vec::new();
    let mut distinct_emails: HashSet<String> = HashSet::new();

    if let Some(acct_id) = account_id {
        let mut stmt = conn.prepare_cached(
            "SELECT account_id, email_norm, forgotten FROM contact_addresses
             WHERE account_id = ?1 AND (source = ?2 OR name_source = ?3)",
        )?;
        let rows = stmt.query_map(params![acct_id, source_str, name_source_str], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
            ))
        })?;
        for row in rows {
            let entry = row?;
            distinct_emails.insert(entry.1.clone());
            affected.push(entry);
        }
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT account_id, email_norm, forgotten FROM contact_addresses
             WHERE source = ?1 OR name_source = ?2",
        )?;
        let rows = stmt.query_map(params![source_str, name_source_str], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
            ))
        })?;
        for row in rows {
            let entry = row?;
            distinct_emails.insert(entry.1.clone());
            affected.push(entry);
        }
    }

    for (acct_id, email_norm, was_forgotten) in affected {
        cleanup_optional_contact_entry_conn(conn, &acct_id, &email_norm, source, was_forgotten)?;
    }

    Ok(distinct_emails.len())
}

/// Counts distinct normalized email addresses currently stored for optional `source`.
pub fn count_optional_source_contacts_conn(
    conn: &Connection,
    source: ContactSource,
    account_id: Option<&str>,
) -> Result<usize> {
    let source_str = source.as_str();
    let count: i64 = if let Some(acct_id) = account_id {
        conn.query_row(
            "SELECT COUNT(DISTINCT email_norm) FROM contact_addresses
             WHERE source = ?1 AND account_id = ?2",
            params![source_str, acct_id],
            |row| row.get(0),
        )?
    } else {
        conn.query_row(
            "SELECT COUNT(DISTINCT email_norm) FROM contact_addresses
             WHERE source = ?1",
            params![source_str],
            |row| row.get(0),
        )?
    };
    Ok(count.max(0) as usize)
}
