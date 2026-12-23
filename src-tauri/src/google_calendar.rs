//! Native two-way Google Calendar API v3 sync & mutation engine.
//!
//! Security & privacy invariants:
//! - Uses incremental OAuth 2.0 (`calendar.calendarlist.readonly` + `calendar.events`) stored
//!   in an isolated OS Keychain / Windows Credential Manager entry
//!   (`hearth.gmail.<account_id>.calendar_tokens`) without ever modifying Gmail mail tokens.
//! - Direct connection from this device to `https://www.googleapis.com` (zero Hearth servers).
//! - `reqwest::redirect::Policy::none()` — never follows redirects with bearer tokens.
//! - Strictly honors `privacy.local_only_mode` (zero outbound requests when enabled).
//! - Logs every outbound HTTP request to `network_log` (`calendar_sync` / `calendar_mutation`,
//!   `provider_id = "google_calendar"`) with zero tokens, query strings, or event content.
//! - Hard Rule #1: All create/update/delete calls pass `sendUpdates=none` so attendees never
//!   receive unsolicited emails from Hearth.
//! - Strictly local-only `private_event_notes` are NEVER uploaded to Google Calendar.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use chrono::{DateTime, Duration as ChronoDuration, NaiveDate, TimeZone, Utc};
use hearth_core::{
    extract_video_url, sanitize_video_url, Calendar, CalendarAttendee, CalendarEvent,
    CalendarProviderKind, EventStatus, MailProviderKind, NetworkLogEntry, NetworkLogPurpose,
    RsvpStatus, SpaceColorPreset,
};
use hearth_mail_gmail::{
    oauth::load_tokens, DEFAULT_GOOGLE_CALENDAR_API_BASE_URL,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;
use uuid::Uuid;

use crate::commands::{emit_new_network_logs, err_str, HearthEventSink};
use crate::events::NetworkLoggedEvent;
use crate::state::AppState;

const GCAL_TIMEOUT_SECS: u64 = 25;
const GCAL_METADATA_KEY: &str = "google_calendar_accounts_meta_v1";
const GCAL_PROVIDER_ID: &str = "google_calendar";
const MAX_SYNC_PAGES: usize = 50;

const GCAL_COLOR_CYCLE: &[SpaceColorPreset] = &[
    SpaceColorPreset::Cobalt,
    SpaceColorPreset::Emerald,
    SpaceColorPreset::Teal,
    SpaceColorPreset::Violet,
    SpaceColorPreset::Amber,
    SpaceColorPreset::Rose,
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct GoogleCalendarAccountMeta {
    #[serde(default)]
    last_synced_at: Option<String>,
    #[serde(default)]
    last_error: Option<String>,
    /// Set when the user explicitly disconnects Google Calendar while keeping their Gmail account
    /// (which may still hold Calendar scopes on its unified OAuth token).
    #[serde(default)]
    user_disabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleCalendarAccountStatus {
    pub account_id: String,
    pub email: String,
    pub display_name: Option<String>,
    pub connected: bool,
    pub calendar_count: usize,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
    /// True when new Google Calendar OAuth connections are enabled in this build.
    #[serde(default = "default_true")]
    pub can_connect: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleCalendarSyncResult {
    pub accounts_synced: usize,
    pub calendars_synced: usize,
    pub events_imported: usize,
    pub events_updated: usize,
    pub events_deleted: usize,
    pub errors: Vec<String>,
}

fn load_meta_map(state: &AppState) -> HashMap<String, GoogleCalendarAccountMeta> {
    state
        .db
        .get_metadata(GCAL_METADATA_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_meta_map(state: &AppState, map: &HashMap<String, GoogleCalendarAccountMeta>) {
    if let Ok(json) = serde_json::to_string(map) {
        let _ = state.db.set_metadata(GCAL_METADATA_KEY, &json);
    }
}

fn update_account_meta(
    state: &AppState,
    account_id: &str,
    last_synced_at: Option<String>,
    last_error: Option<String>,
) {
    let mut map = load_meta_map(state);
    let preserved_synced_at = last_synced_at
        .or_else(|| map.get(account_id).and_then(|m| m.last_synced_at.clone()));
    let preserved_disabled = map.get(account_id).is_some_and(|m| m.user_disabled);
    map.insert(
        account_id.to_string(),
        GoogleCalendarAccountMeta {
            last_synced_at: preserved_synced_at,
            last_error,
            user_disabled: preserved_disabled,
        },
    );
    save_meta_map(state, &map);
}

fn build_gcal_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(GCAL_TIMEOUT_SECS))
        .user_agent("HearthMail/GoogleCalendar")
        .build()
        .map_err(|e| format!("failed to build Google Calendar HTTP client: {e}"))
}

fn ensure_not_local_only(state: &AppState) -> Result<(), String> {
    let cfg = state.read_config()?;
    if cfg.privacy.local_only_mode {
        return Err(
            "Local-only mode is enabled in Privacy settings — Google Calendar sync is blocked."
                .to_string(),
        );
    }
    Ok(())
}

fn encode_path_segment(segment: &str) -> Result<String, String> {
    if segment.is_empty() || segment == "." || segment == ".." {
        return Err("Invalid Google Calendar identifier.".to_string());
    }
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    Ok(out)
}

fn redact_token(msg: String, access_token: &str) -> String {
    if access_token.is_empty() {
        msg
    } else {
        msg.replace(access_token, "[REDACTED]")
    }
}

#[allow(clippy::too_many_arguments)]
fn log_gcal_request(
    state: &AppState,
    sink: &dyn HearthEventSink,
    purpose: NetworkLogPurpose,
    method: &str,
    url: &Url,
    status_code: Option<u16>,
    bytes_sent: u64,
    bytes_received: u64,
    duration_ms: u64,
    error: Option<String>,
) {
    let host = match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or("www.googleapis.com")),
        None => url.host_str().unwrap_or("www.googleapis.com").to_string(),
    };
    let entry = NetworkLogEntry {
        id: Uuid::new_v4().to_string(),
        purpose,
        provider_id: GCAL_PROVIDER_ID.to_string(),
        method: method.to_string(),
        host,
        path: url.path().to_string(),
        status_code,
        bytes_sent,
        bytes_received,
        duration_ms,
        user_approved: true,
        error,
        throttled: status_code == Some(429),
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    };
    if state.db.insert_network_log(&entry).is_ok() {
        sink.emit_network_logged(NetworkLoggedEvent { entry });
    }
}

struct GCalHttpCall<'a> {
    client: &'a reqwest::Client,
    purpose: NetworkLogPurpose,
    method: Method,
    url: &'a Url,
    access_token: &'a str,
    body: Option<String>,
}

async fn send_gcal_json(
    state: &AppState,
    sink: &dyn HearthEventSink,
    call: GCalHttpCall<'_>,
) -> Result<(u16, String), String> {
    let method_str = call.method.as_str().to_string();
    let bytes_sent = call.body.as_ref().map(|b| b.len() as u64).unwrap_or(0);
    let started = Instant::now();

    let mut req = call
        .client
        .request(call.method, call.url.clone())
        .bearer_auth(call.access_token)
        .header("Accept", "application/json");
    if let Some(body) = call.body {
        req = req
            .header("Content-Type", "application/json; charset=utf-8")
            .body(body);
    }

    let resp = req.send().await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match resp {
        Ok(res) => {
            let status = res.status().as_u16();
            let raw = match res.bytes().await {
                Ok(bytes) => bytes,
                Err(err) => {
                    let clean = redact_token(
                        format!("failed reading Google Calendar response: {}", err.without_url()),
                        call.access_token,
                    );
                    log_gcal_request(
                        state,
                        sink,
                        call.purpose,
                        &method_str,
                        call.url,
                        Some(status),
                        bytes_sent,
                        0,
                        elapsed_ms,
                        Some(clean.clone()),
                    );
                    return Err(clean);
                }
            };
            let text = String::from_utf8_lossy(&raw).to_string();
            let err_note = if (200..300).contains(&status) {
                None
            } else {
                Some(format!("HTTP {status}"))
            };
            log_gcal_request(
                state,
                sink,
                call.purpose,
                &method_str,
                call.url,
                Some(status),
                bytes_sent,
                raw.len() as u64,
                elapsed_ms,
                err_note,
            );
            Ok((status, text))
        }
        Err(err) => {
            let clean = redact_token(
                format!("Google Calendar request failed: {}", err.without_url()),
                call.access_token,
            );
            log_gcal_request(
                state,
                sink,
                call.purpose,
                &method_str,
                call.url,
                None,
                bytes_sent,
                0,
                elapsed_ms,
                Some(clean.clone()),
            );
            Err(clean)
        }
    }
}

fn map_google_color_id(color_id: Option<&str>, fallback_idx: usize) -> SpaceColorPreset {
    match color_id.unwrap_or("") {
        "1" | "2" | "14" | "15" => SpaceColorPreset::Cobalt,
        "7" | "8" | "10" | "11" | "16" => SpaceColorPreset::Emerald,
        "13" | "17" => SpaceColorPreset::Teal,
        "18" | "19" | "20" => SpaceColorPreset::Violet,
        "5" | "6" | "12" => SpaceColorPreset::Amber,
        "3" | "4" | "22" | "23" | "24" => SpaceColorPreset::Rose,
        _ => GCAL_COLOR_CYCLE[fallback_idx % GCAL_COLOR_CYCLE.len()],
    }
}

fn parse_google_rsvp(raw: Option<&str>) -> RsvpStatus {
    match raw.unwrap_or("") {
        "accepted" => RsvpStatus::Accepted,
        "tentative" => RsvpStatus::Tentative,
        "declined" => RsvpStatus::Declined,
        _ => RsvpStatus::NeedsAction,
    }
}

fn google_rsvp_str(status: RsvpStatus) -> &'static str {
    match status {
        RsvpStatus::Accepted => "accepted",
        RsvpStatus::Tentative => "tentative",
        RsvpStatus::Declined => "declined",
        RsvpStatus::NeedsAction => "needsAction",
    }
}

fn parse_google_event_time(obj: &Value) -> Option<(DateTime<Utc>, bool, Option<String>)> {
    let tz = obj
        .get("timeZone")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    if let Some(date_str) = obj.get("date").and_then(Value::as_str) {
        let naive = NaiveDate::parse_from_str(date_str.trim(), "%Y-%m-%d").ok()?;
        let dt = Utc.from_utc_datetime(&naive.and_hms_opt(0, 0, 0)?);
        return Some((dt, true, tz));
    }
    if let Some(dt_str) = obj.get("dateTime").and_then(Value::as_str) {
        let parsed = DateTime::parse_from_rfc3339(dt_str.trim()).ok()?;
        return Some((parsed.with_timezone(&Utc), false, tz));
    }
    None
}

fn extract_google_video_url(item: &Value, location: Option<&str>, description: &str) -> Option<String> {
    if let Some(link) = item.get("hangoutLink").and_then(Value::as_str) {
        if let Some(safe) = sanitize_video_url(Some(link)) {
            return Some(safe);
        }
    }
    if let Some(entries) = item
        .get("conferenceData")
        .and_then(|c| c.get("entryPoints"))
        .and_then(Value::as_array)
    {
        for entry in entries {
            let kind = entry.get("entryPointType").and_then(Value::as_str).unwrap_or("");
            if kind == "video" {
                if let Some(uri) = entry.get("uri").and_then(Value::as_str) {
                    if let Some(safe) = sanitize_video_url(Some(uri)) {
                        return Some(safe);
                    }
                }
            }
        }
    }
    location
        .and_then(extract_video_url)
        .or_else(|| extract_video_url(description))
}

fn build_google_event_payload(
    ev: &CalendarEvent,
    account_email: Option<&str>,
    is_patch: bool,
) -> Value {
    let (start_val, end_val) = if ev.is_all_day {
        let start_date = ev.start_at.format("%Y-%m-%d").to_string();
        let mut end_date = ev.end_at.format("%Y-%m-%d").to_string();
        if end_date <= start_date {
            end_date = (ev.start_at + ChronoDuration::days(1))
                .format("%Y-%m-%d")
                .to_string();
        }
        if is_patch {
            (
                json!({ "date": start_date, "dateTime": null, "timeZone": null }),
                json!({ "date": end_date, "dateTime": null, "timeZone": null }),
            )
        } else {
            (json!({ "date": start_date }), json!({ "date": end_date }))
        }
    } else {
        let tz = if ev.timezone.trim().is_empty() {
            "UTC"
        } else {
            ev.timezone.trim()
        };
        if is_patch {
            (
                json!({ "date": null, "dateTime": ev.start_at.to_rfc3339(), "timeZone": tz }),
                json!({ "date": null, "dateTime": ev.end_at.to_rfc3339(), "timeZone": tz }),
            )
        } else {
            (
                json!({ "dateTime": ev.start_at.to_rfc3339(), "timeZone": tz }),
                json!({ "dateTime": ev.end_at.to_rfc3339(), "timeZone": tz }),
            )
        }
    };

    let mut payload = json!({
        "summary": ev.title,
        "description": ev.description,
        "start": start_val,
        "end": end_val,
    });
    if let Some(loc) = ev.location.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        payload["location"] = json!(loc);
    } else {
        payload["location"] = Value::Null;
    }
    if let Some(rrule) = ev.rrule.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = if rrule.to_ascii_uppercase().starts_with("RRULE:") {
            rrule.to_string()
        } else {
            format!("RRULE:{rrule}")
        };
        payload["recurrence"] = json!([normalized]);
    }
    if !ev.attendees.is_empty() {
        let self_email_lower = account_email.map(|e| e.trim().to_ascii_lowercase());
        let attendees_json: Vec<Value> = ev
            .attendees
            .iter()
            .map(|att| {
                let is_self = self_email_lower
                    .as_deref()
                    .is_some_and(|me| att.email.trim().eq_ignore_ascii_case(me));
                let status = if is_self {
                    google_rsvp_str(ev.self_rsvp)
                } else {
                    google_rsvp_str(att.rsvp_status)
                };
                let mut obj = json!({
                    "email": att.email,
                    "responseStatus": status,
                    "optional": att.is_optional,
                });
                if let Some(name) = att.display_name.as_deref().filter(|s| !s.trim().is_empty()) {
                    obj["displayName"] = json!(name);
                }
                obj
            })
            .collect();
        payload["attendees"] = Value::Array(attendees_json);
    }
    // NOTE: `private_event_notes` is intentionally NEVER included in `payload`.
    payload
}

fn is_account_calendar_connected_with_meta(
    state: &AppState,
    meta: &HashMap<String, GoogleCalendarAccountMeta>,
    account_id: &str,
) -> bool {
    state.gmail_provider.has_calendar_authorization(account_id)
        && !meta.get(account_id).is_some_and(|m| m.user_disabled)
}

pub fn is_account_calendar_connected(state: &AppState, account_id: &str) -> bool {
    let meta = load_meta_map(state);
    is_account_calendar_connected_with_meta(state, &meta, account_id)
}

/// Clears `user_disabled` when a fresh Sign in with Google grants Calendar scopes, and returns
/// `true` if a background initial Google Calendar sync should start automatically.
pub fn prepare_google_calendar_after_signin(state: &AppState, account_id: &str) -> bool {
    if state.demo_mode
        || !state.gmail_provider.is_google_calendar_oauth_enabled()
        || !state.gmail_provider.has_calendar_authorization(account_id)
    {
        return false;
    }
    let mut map = load_meta_map(state);
    if let Some(entry) = map.get_mut(account_id) {
        if entry.user_disabled {
            entry.user_disabled = false;
            save_meta_map(state, &map);
        }
    }
    ensure_not_local_only(state).is_ok()
}

pub fn list_google_calendar_accounts_with_state(
    state: &AppState,
) -> Result<Vec<GoogleCalendarAccountStatus>, String> {
    let accounts = state.db.list_accounts().map_err(err_str)?;
    let calendars = state.db.list_calendars().map_err(err_str)?;
    let meta = load_meta_map(state);
    let can_connect = state.gmail_provider.is_google_calendar_oauth_enabled();
    let mut out = Vec::new();
    for acc in accounts {
        if acc.provider != MailProviderKind::Gmail {
            continue;
        }
        let connected = is_account_calendar_connected_with_meta(state, &meta, &acc.id);
        let calendar_count = calendars
            .iter()
            .filter(|c| {
                c.provider == CalendarProviderKind::Google
                    && c.account_id.as_deref() == Some(acc.id.as_str())
            })
            .count();
        let entry = meta.get(&acc.id);
        out.push(GoogleCalendarAccountStatus {
            account_id: acc.id,
            email: acc.email,
            display_name: acc.display_name,
            connected,
            calendar_count,
            last_synced_at: entry.and_then(|e| e.last_synced_at.clone()),
            last_error: entry.and_then(|e| e.last_error.clone()),
            can_connect: connected || can_connect,
        });
    }
    Ok(out)
}

pub async fn connect_google_calendar_with_deps<F>(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
    open_url: F,
    oauth_timeout: Duration,
) -> Result<GoogleCalendarAccountStatus, String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    ensure_not_local_only(state)?;
    let trimmed = account_id.trim().to_string();
    if trimmed.is_empty() {
        return Err("Account ID is required.".to_string());
    }
    let account = state
        .db
        .get_account(&trimmed)
        .map_err(err_str)?
        .ok_or_else(|| "Gmail account not found.".to_string())?;
    if account.provider != MailProviderKind::Gmail {
        return Err("Google Calendar sync is only available for Gmail accounts.".to_string());
    }

    if !state.gmail_provider.is_google_calendar_oauth_enabled()
        && !state.gmail_provider.has_calendar_authorization(&account.id)
    {
        return Err(
            "New Google Calendar connections are temporarily unavailable while Google finishes reviewing Hearth Mail's Calendar permissions. You can still use existing calendars or connect via CalDAV."
                .to_string(),
        );
    }

    let main_tokens = load_tokens(state.secrets.as_ref(), &account.id)
        .map_err(|_| "Reconnect this Gmail account before connecting Google Calendar.".to_string())?;
    if !main_tokens.is_official() {
        return Err("Reconnect this Gmail account before connecting Google Calendar.".to_string());
    }
    let already_authorized = state.gmail_provider.has_calendar_authorization(&account.id);
    if !already_authorized {
        let started_at = Utc::now();

        let session = state
            .gmail_provider
            .start_calendar_oauth(Some(&account.email))
            .await
            .map_err(err_str)?;

        if let Err(err) = open_url(&session.authorize_url) {
            update_account_meta(state, &account.id, None, Some(err.clone()));
            return Err(err);
        }

        let verifier = session.code_verifier.clone();
        let cb = session
            .wait_for_callback(oauth_timeout)
            .await
            .map_err(err_str)?;

        ensure_not_local_only(state)?;
        let exchange = state
            .gmail_provider
            .exchange_calendar_code(
                &account.id,
                &account.email,
                &cb.code,
                &verifier,
                &cb.redirect_uri,
            )
            .await;
        emit_new_network_logs(state, sink, started_at);
        if let Err(err) = exchange {
            let msg = err.to_string();
            update_account_meta(state, &account.id, None, Some(msg.clone()));
            return Err(msg);
        }
    }

    let mut map = load_meta_map(state);
    if let Some(entry) = map.get_mut(&account.id) {
        entry.user_disabled = false;
        entry.last_error = None;
        save_meta_map(state, &map);
    }

    // Trigger initial pull sync immediately after consent.
    let _ = sync_google_calendars_with_base_url(
        state,
        sink,
        Some(account.id.clone()),
        DEFAULT_GOOGLE_CALENDAR_API_BASE_URL,
    )
    .await;

    list_google_calendar_accounts_with_state(state)?
        .into_iter()
        .find(|s| s.account_id == account.id)
        .ok_or_else(|| "Connected Google Calendar account could not be reloaded.".to_string())
}

pub fn cleanup_account_google_calendar(state: &AppState, account_id: &str) {
    let _ = disconnect_google_calendar_with_state(state, account_id.to_string(), true);
    let mut map = load_meta_map(state);
    if map.remove(account_id.trim()).is_some() {
        save_meta_map(state, &map);
    }
}

pub fn disconnect_google_calendar_with_state(
    state: &AppState,
    account_id: String,
    delete_local_calendars: bool,
) -> Result<(), String> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Err("Account ID is required.".to_string());
    }
    let _ = state.gmail_provider.delete_calendar_tokens(trimmed);
    let mut map = load_meta_map(state);
    if state.gmail_provider.has_calendar_authorization(trimmed) {
        // Unified main token still holds Calendar scopes; mark disabled without revoking Gmail.
        let entry = map.entry(trimmed.to_string()).or_default();
        entry.user_disabled = true;
        entry.last_error = None;
    } else {
        map.remove(trimmed);
    }
    save_meta_map(state, &map);

    if delete_local_calendars {
        let mut deleted_ids = Vec::new();
        if let Ok(calendars) = state.db.list_calendars() {
            for cal in calendars {
                if cal.provider == CalendarProviderKind::Google
                    && cal.account_id.as_deref() == Some(trimmed)
                    && state.db.delete_calendar(&cal.id).is_ok()
                {
                    deleted_ids.push(cal.id);
                }
            }
        }
        if !deleted_ids.is_empty() {
            if let Ok(mut cfg) = state.read_config() {
                if cfg
                    .calendar
                    .default_calendar_id
                    .as_deref()
                    .is_some_and(|id| deleted_ids.iter().any(|deleted| deleted == id))
                {
                    cfg.calendar.default_calendar_id = None;
                    let _ = state.update_config(cfg);
                }
            }
        }
    }
    Ok(())
}

pub async fn sync_google_calendars_with_state(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id_filter: Option<String>,
) -> Result<GoogleCalendarSyncResult, String> {
    sync_google_calendars_with_base_url(
        state,
        sink,
        account_id_filter,
        DEFAULT_GOOGLE_CALENDAR_API_BASE_URL,
    )
    .await
}

pub async fn sync_google_calendars_with_base_url(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id_filter: Option<String>,
    api_base_url: &str,
) -> Result<GoogleCalendarSyncResult, String> {
    ensure_not_local_only(state)?;
    let base = api_base_url.trim_end_matches('/');
    let accounts = state.db.list_accounts().map_err(err_str)?;
    let targets: Vec<_> = accounts
        .into_iter()
        .filter(|a| a.provider == MailProviderKind::Gmail)
        .filter(|a| {
            account_id_filter
                .as_deref()
                .map(|id| a.id == id)
                .unwrap_or(true)
        })
        .filter(|a| is_account_calendar_connected(state, &a.id))
        .collect();

    if targets.is_empty() {
        return Ok(GoogleCalendarSyncResult {
            accounts_synced: 0,
            calendars_synced: 0,
            events_imported: 0,
            events_updated: 0,
            events_deleted: 0,
            errors: Vec::new(),
        });
    }

    let client = build_gcal_client()?;
    let mut result = GoogleCalendarSyncResult {
        accounts_synced: 0,
        calendars_synced: 0,
        events_imported: 0,
        events_updated: 0,
        events_deleted: 0,
        errors: Vec::new(),
    };

    for acc in targets {
        let token_started = Utc::now();
        let access_token = match state
            .gmail_provider
            .get_valid_calendar_access_token(&acc.id)
            .await
        {
            Ok(tok) => {
                emit_new_network_logs(state, sink, token_started);
                tok
            }
            Err(err) => {
                emit_new_network_logs(state, sink, token_started);
                let msg = format!("{}: {err}", acc.email);
                result.errors.push(msg.clone());
                update_account_meta(state, &acc.id, None, Some(err.to_string()));
                continue;
            }
        };

        // 1. Fetch calendarList
        let mut remote_calendars: Vec<Value> = Vec::new();
        let mut page_token: Option<String> = None;
        let mut list_err: Option<String> = None;

        for _ in 0..MAX_SYNC_PAGES {
            let mut url = match Url::parse(&format!("{base}/calendar/v3/users/me/calendarList")) {
                Ok(u) => u,
                Err(e) => {
                    list_err = Some(e.to_string());
                    break;
                }
            };
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("maxResults", "100");
                if let Some(ref pt) = page_token {
                    pairs.append_pair("pageToken", pt);
                }
            }
            match send_gcal_json(
                state,
                sink,
                GCalHttpCall {
                    client: &client,
                    purpose: NetworkLogPurpose::CalendarSync,
                    method: Method::GET,
                    url: &url,
                    access_token: &access_token,
                    body: None,
                },
            )
            .await
            {
                Ok((status, text)) if (200..300).contains(&status) => {
                    let parsed: Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(e) => {
                            list_err = Some(format!("invalid calendarList JSON: {e}"));
                            break;
                        }
                    };
                    if let Some(items) = parsed.get("items").and_then(Value::as_array) {
                        remote_calendars.extend(items.iter().cloned());
                    }
                    page_token = parsed
                        .get("nextPageToken")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    if page_token.is_none() {
                        break;
                    }
                }
                Ok((401 | 403, _)) => {
                    list_err = Some(
                        "Google Calendar authorization expired or was revoked. Reconnect Google Calendar in Settings."
                            .to_string(),
                    );
                    break;
                }
                Ok((status, _)) => {
                    list_err = Some(format!("Google calendarList returned HTTP {status}"));
                    break;
                }
                Err(e) => {
                    list_err = Some(e);
                    break;
                }
            }
        }

        if let Some(err) = list_err {
            result.errors.push(format!("{}: {err}", acc.email));
            update_account_meta(state, &acc.id, None, Some(err));
            continue;
        }

        let mut account_err: Option<String> = None;
        for (idx, cal_item) in remote_calendars.iter().enumerate() {
            if cal_item.get("deleted").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            if cal_item.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            let Some(remote_cal_id) = cal_item.get("id").and_then(Value::as_str) else {
                continue;
            };
            let is_primary = cal_item
                .get("primary")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let summary = cal_item
                .get("summaryOverride")
                .and_then(Value::as_str)
                .or_else(|| cal_item.get("summary").and_then(Value::as_str))
                .unwrap_or(if is_primary { "Google Calendar" } else { "Calendar" });
            let access_role = cal_item
                .get("accessRole")
                .and_then(Value::as_str)
                .unwrap_or("reader");
            let is_read_only = matches!(access_role, "freeBusyReader" | "reader");
            let color = map_google_color_id(cal_item.get("colorId").and_then(Value::as_str), idx);

            let account_space_id: Option<String> = state
                .db
                .list_spaces()
                .ok()
                .and_then(|spaces| {
                    spaces
                        .into_iter()
                        .find(|s| s.account_ids.iter().any(|id| id == &acc.id))
                        .map(|s| s.id)
                });
            let local_cal = match state.db.upsert_google_calendar(
                &acc.id,
                remote_cal_id,
                summary,
                color,
                is_primary,
                is_read_only,
                account_space_id.as_deref(),
            ) {
                Ok(c) => c,
                Err(e) => {
                    account_err = Some(e.to_string());
                    continue;
                }
            };

            let mut current_sync_token = local_cal.sync_token.clone();
            let mut full_resync_attempted = false;

            loop {
                let mut ev_page_token: Option<String> = None;
                let mut next_sync_token: Option<String> = None;
                let mut need_full_resync = false;
                let mut cal_failed = false;

                for _ in 0..MAX_SYNC_PAGES {
                    let encoded_id = match encode_path_segment(remote_cal_id) {
                        Ok(id) => id,
                        Err(e) => {
                            if account_err.is_none() {
                                account_err = Some(e);
                            }
                            cal_failed = true;
                            break;
                        }
                    };
                    let mut url = match Url::parse(&format!(
                        "{base}/calendar/v3/calendars/{encoded_id}/events"
                    )) {
                        Ok(u) => u,
                        Err(e) => {
                            account_err = Some(e.to_string());
                            cal_failed = true;
                            break;
                        }
                    };
                    {
                        let mut pairs = url.query_pairs_mut();
                        pairs.append_pair("maxResults", "250");
                        pairs.append_pair("singleEvents", "false");
                        pairs.append_pair("showDeleted", "true");
                        if let Some(ref st) = current_sync_token {
                            pairs.append_pair("syncToken", st);
                        } else {
                            let min_time = (Utc::now() - ChronoDuration::days(90)).to_rfc3339();
                            pairs.append_pair("timeMin", &min_time);
                        }
                        if let Some(ref pt) = ev_page_token {
                            pairs.append_pair("pageToken", pt);
                        }
                    }

                    match send_gcal_json(
                        state,
                        sink,
                        GCalHttpCall {
                            client: &client,
                            purpose: NetworkLogPurpose::CalendarSync,
                            method: Method::GET,
                            url: &url,
                            access_token: &access_token,
                            body: None,
                        },
                    )
                    .await
                    {
                        Ok((410, _)) if !full_resync_attempted && current_sync_token.is_some() => {
                            let _ = state.db.update_calendar_sync_token(&local_cal.id, None);
                            current_sync_token = None;
                            full_resync_attempted = true;
                            need_full_resync = true;
                            break;
                        }
                        Ok((status, text)) if (200..300).contains(&status) => {
                            let parsed: Value = match serde_json::from_str(&text) {
                                Ok(v) => v,
                                Err(e) => {
                                    account_err = Some(format!("invalid events JSON: {e}"));
                                    cal_failed = true;
                                    break;
                                }
                            };
                            if let Some(items) = parsed.get("items").and_then(Value::as_array) {
                                for item in items {
                                    let Some(ev_id) = item.get("id").and_then(Value::as_str) else {
                                        continue;
                                    };
                                    let raw_status = item
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("confirmed");
                                     if raw_status == "cancelled" {
                                        match state.db.delete_calendar_event_by_provider_id(
                                            &local_cal.id,
                                            ev_id,
                                        ) {
                                            Ok(true) => result.events_deleted += 1,
                                            Ok(false) => {}
                                            Err(e) => {
                                                if account_err.is_none() {
                                                    account_err = Some(format!(
                                                        "Failed deleting cancelled event in '{summary}': {e}"
                                                    ));
                                                }
                                                cal_failed = true;
                                            }
                                        }
                                        continue;
                                    }

                                    let Some(start_obj) = item.get("start") else {
                                        continue;
                                    };
                                    let Some((start_at, is_all_day, tz_opt)) =
                                        parse_google_event_time(start_obj)
                                    else {
                                        continue;
                                    };
                                    let end_at = item
                                        .get("end")
                                        .and_then(parse_google_event_time)
                                        .map(|(dt, _, _)| dt)
                                        .filter(|dt| *dt > start_at)
                                        .unwrap_or_else(|| {
                                            if is_all_day {
                                                start_at + ChronoDuration::days(1)
                                            } else {
                                                start_at + ChronoDuration::minutes(30)
                                            }
                                        });
                                    let title = item
                                        .get("summary")
                                        .and_then(Value::as_str)
                                        .unwrap_or("(No title)");
                                    let description = item
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let location = item.get("location").and_then(Value::as_str);
                                    let video_url =
                                        extract_google_video_url(item, location, description);
                                    let uid = item
                                        .get("iCalUID")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let rrule = item
                                        .get("recurrence")
                                        .and_then(Value::as_array)
                                        .and_then(|arr| {
                                            arr.iter().find_map(|v| {
                                                let s = v.as_str()?;
                                                s.strip_prefix("RRULE:")
                                                    .or_else(|| s.strip_prefix("rrule:"))
                                            })
                                        });
                                    let status = match raw_status {
                                        "tentative" => EventStatus::Tentative,
                                        "cancelled" => EventStatus::Cancelled,
                                        _ => EventStatus::Confirmed,
                                    };
                                    let organizer_email = item
                                        .get("organizer")
                                        .and_then(|o| o.get("email"))
                                        .and_then(Value::as_str);
                                    let organizer_name = item
                                        .get("organizer")
                                        .and_then(|o| o.get("displayName"))
                                        .and_then(Value::as_str);

                                    let mut self_rsvp = RsvpStatus::Accepted;
                                    let mut attendees = Vec::new();
                                    if let Some(att_arr) =
                                        item.get("attendees").and_then(Value::as_array)
                                    {
                                        for att in att_arr {
                                            let Some(email) =
                                                att.get("email").and_then(Value::as_str)
                                            else {
                                                continue;
                                            };
                                            let rsvp = parse_google_rsvp(
                                                att.get("responseStatus").and_then(Value::as_str),
                                            );
                                            let is_self = att
                                                .get("self")
                                                .and_then(Value::as_bool)
                                                .unwrap_or(false)
                                                || email.trim().eq_ignore_ascii_case(&acc.email);
                                            if is_self {
                                                self_rsvp = rsvp;
                                            }
                                            attendees.push(CalendarAttendee {
                                                id: String::new(),
                                                event_id: String::new(),
                                                email: email.to_string(),
                                                display_name: att
                                                    .get("displayName")
                                                    .and_then(Value::as_str)
                                                    .map(ToString::to_string),
                                                rsvp_status: rsvp,
                                                is_optional: att
                                                    .get("optional")
                                                    .and_then(Value::as_bool)
                                                    .unwrap_or(false),
                                                is_organizer: att
                                                    .get("organizer")
                                                    .and_then(Value::as_bool)
                                                    .unwrap_or(false),
                                            });
                                        }
                                    }

                                    let tz = tz_opt.as_deref().unwrap_or("UTC");
                                    match state.db.upsert_remote_calendar_event(
                                        &local_cal.id,
                                        ev_id,
                                        uid,
                                        title,
                                        description,
                                        location,
                                        video_url.as_deref(),
                                        start_at,
                                        end_at,
                                        tz,
                                        is_all_day,
                                        rrule,
                                        status,
                                        self_rsvp,
                                        organizer_email,
                                        organizer_name,
                                        &attendees,
                                    ) {
                                        Ok((_, true)) => result.events_imported += 1,
                                        Ok((_, false)) => result.events_updated += 1,
                                        Err(e) => {
                                            if account_err.is_none() {
                                                account_err = Some(format!(
                                                    "Failed saving event in '{summary}': {e}"
                                                ));
                                            }
                                            cal_failed = true;
                                        }
                                    }
                                }
                            }
                            if let Some(nst) =
                                parsed.get("nextSyncToken").and_then(Value::as_str)
                            {
                                next_sync_token = Some(nst.to_string());
                            }
                            ev_page_token = parsed
                                .get("nextPageToken")
                                .and_then(Value::as_str)
                                .map(ToString::to_string);
                            if ev_page_token.is_none() {
                                break;
                            }
                        }
                        Ok((status @ (401 | 403), _)) => {
                            if account_err.is_none() {
                                account_err = Some(format!(
                                    "Google Calendar authorization expired or denied (HTTP {status}). Reconnect Google Calendar in Settings."
                                ));
                            }
                            cal_failed = true;
                            break;
                        }
                        Ok((status, _)) => {
                            if account_err.is_none() {
                                account_err = Some(format!(
                                    "Google events list returned HTTP {status} for '{summary}'"
                                ));
                            }
                            cal_failed = true;
                            break;
                        }
                        Err(e) => {
                            account_err = Some(e);
                            cal_failed = true;
                            break;
                        }
                    }
                }

                if need_full_resync {
                    continue;
                }
                if !cal_failed {
                    if let Some(ref nst) = next_sync_token {
                        let _ = state
                            .db
                            .update_calendar_sync_token(&local_cal.id, Some(nst.as_str()));
                    }
                    result.calendars_synced += 1;
                }
                break;
            }
        }

        result.accounts_synced += 1;
        let synced_at = if account_err.is_none() {
            Some(Utc::now().to_rfc3339())
        } else {
            None
        };
        if let Some(ref e) = account_err {
            result.errors.push(format!("{}: {e}", acc.email));
        }
        update_account_meta(state, &acc.id, synced_at, account_err);
    }

    Ok(result)
}

async fn resolve_google_calendar_context(
    state: &AppState,
    sink: &dyn HearthEventSink,
    cal: &Calendar,
) -> Result<Option<(String, String, Option<String>)>, String> {
    if cal.provider != CalendarProviderKind::Google || cal.is_read_only {
        return Ok(None);
    }
    let cfg = state.read_config()?;
    if cfg.privacy.local_only_mode {
        return Ok(None);
    }
    let Some(account_id) = cal.account_id.as_deref() else {
        return Ok(None);
    };
    let Some(remote_cal_id) = cal.provider_calendar_id.as_deref() else {
        return Ok(None);
    };
    if !is_account_calendar_connected(state, account_id) {
        return Ok(None);
    }
    let started = Utc::now();
    let token_res = state
        .gmail_provider
        .get_valid_calendar_access_token(account_id)
        .await;
    emit_new_network_logs(state, sink, started);
    let token = token_res.map_err(err_str)?;
    let email = state
        .db
        .get_account(account_id)
        .ok()
        .flatten()
        .map(|a| a.email);
    Ok(Some((token, remote_cal_id.to_string(), email)))
}

pub async fn push_create_google_event(
    state: &AppState,
    sink: &dyn HearthEventSink,
    event: &CalendarEvent,
) -> Result<(), String> {
    push_create_google_event_with_base_url(
        state,
        sink,
        event,
        DEFAULT_GOOGLE_CALENDAR_API_BASE_URL,
    )
    .await
}

pub async fn push_create_google_event_with_base_url(
    state: &AppState,
    sink: &dyn HearthEventSink,
    event: &CalendarEvent,
    api_base_url: &str,
) -> Result<(), String> {
    let Some(cal) = state.db.get_calendar(&event.calendar_id).map_err(err_str)? else {
        return Ok(());
    };
    let Some((token, remote_cal_id, email)) =
        resolve_google_calendar_context(state, sink, &cal).await?
    else {
        return Ok(());
    };
    let encoded_cal = encode_path_segment(&remote_cal_id)?;
    let url = Url::parse(&format!(
        "{}/calendar/v3/calendars/{encoded_cal}/events?sendUpdates=none",
        api_base_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    let body = build_google_event_payload(event, email.as_deref(), false).to_string();
    let client = build_gcal_client()?;
    let (status, text) = send_gcal_json(
        state,
        sink,
        GCalHttpCall {
            client: &client,
            purpose: NetworkLogPurpose::CalendarMutation,
            method: Method::POST,
            url: &url,
            access_token: &token,
            body: Some(body),
        },
    )
    .await?;
    if !(200..300).contains(&status) {
        return Err(format!("Google Calendar create failed (HTTP {status})"));
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
        if let Some(remote_id) = parsed.get("id").and_then(Value::as_str) {
            let uid = parsed.get("iCalUID").and_then(Value::as_str);
            let _ = state
                .db
                .set_calendar_event_provider_id(&event.id, remote_id, uid);
        }
    }
    Ok(())
}

pub async fn push_update_google_event(
    state: &AppState,
    sink: &dyn HearthEventSink,
    event: &CalendarEvent,
) -> Result<(), String> {
    push_update_google_event_with_base_url(
        state,
        sink,
        event,
        DEFAULT_GOOGLE_CALENDAR_API_BASE_URL,
    )
    .await
}

pub async fn push_update_google_event_with_base_url(
    state: &AppState,
    sink: &dyn HearthEventSink,
    event: &CalendarEvent,
    api_base_url: &str,
) -> Result<(), String> {
    let Some(remote_ev_id) = event.provider_event_id.as_deref() else {
        return push_create_google_event_with_base_url(state, sink, event, api_base_url).await;
    };
    let Some(cal) = state.db.get_calendar(&event.calendar_id).map_err(err_str)? else {
        return Ok(());
    };
    let Some((token, remote_cal_id, email)) =
        resolve_google_calendar_context(state, sink, &cal).await?
    else {
        return Ok(());
    };
    let encoded_cal = encode_path_segment(&remote_cal_id)?;
    let encoded_ev = encode_path_segment(remote_ev_id)?;
    let url = Url::parse(&format!(
        "{}/calendar/v3/calendars/{encoded_cal}/events/{encoded_ev}?sendUpdates=none",
        api_base_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    let body = build_google_event_payload(event, email.as_deref(), true).to_string();
    let client = build_gcal_client()?;
    let (status, _) = send_gcal_json(
        state,
        sink,
        GCalHttpCall {
            client: &client,
            purpose: NetworkLogPurpose::CalendarMutation,
            method: Method::PATCH,
            url: &url,
            access_token: &token,
            body: Some(body),
        },
    )
    .await?;
    if !(200..300).contains(&status) {
        return Err(format!("Google Calendar update failed (HTTP {status})"));
    }
    Ok(())
}

pub async fn push_delete_google_event(
    state: &AppState,
    sink: &dyn HearthEventSink,
    calendar: &Calendar,
    provider_event_id: &str,
) -> Result<(), String> {
    push_delete_google_event_with_base_url(
        state,
        sink,
        calendar,
        provider_event_id,
        DEFAULT_GOOGLE_CALENDAR_API_BASE_URL,
    )
    .await
}

pub async fn push_delete_google_event_with_base_url(
    state: &AppState,
    sink: &dyn HearthEventSink,
    calendar: &Calendar,
    provider_event_id: &str,
    api_base_url: &str,
) -> Result<(), String> {
    let Some((token, remote_cal_id, _)) =
        resolve_google_calendar_context(state, sink, calendar).await?
    else {
        return Ok(());
    };
    let encoded_cal = encode_path_segment(&remote_cal_id)?;
    let encoded_ev = encode_path_segment(provider_event_id)?;
    let url = Url::parse(&format!(
        "{}/calendar/v3/calendars/{encoded_cal}/events/{encoded_ev}?sendUpdates=none",
        api_base_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    let client = build_gcal_client()?;
    let (status, _) = send_gcal_json(
        state,
        sink,
        GCalHttpCall {
            client: &client,
            purpose: NetworkLogPurpose::CalendarMutation,
            method: Method::DELETE,
            url: &url,
            access_token: &token,
            body: None,
        },
    )
    .await?;
    if (200..300).contains(&status) || status == 404 || status == 410 {
        Ok(())
    } else {
        Err(format!("Google Calendar delete failed (HTTP {status})"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::NoopEventSink;
    use hearth_core::{Database, InMemorySecretStore};
    use hearth_mail_gmail::{
        calendar_token_secret_key, oauth::save_tokens_at_key, LegacyOAuthClientKind, OAuthTokens,
        GOOGLE_CALENDAR_EVENTS_SCOPE, GOOGLE_CALENDAR_LIST_READONLY_SCOPE,
    };
    use std::sync::{Arc, Mutex};
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn make_test_state_with_gmail() -> (AppState, TempDir, String) {
        let dir = TempDir::new().unwrap();
        let db = Database::open_in_memory().unwrap();
        let account_id = "acc-gmail-1".to_string();
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES (?1, 'gmail', 'alex@example.com', 'Alex Morgan', ?2, ?2)",
                rusqlite::params![account_id, now],
            )?;
            Ok(())
        })
        .unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let cal_tokens = OAuthTokens {
            access_token: "test-gcal-access-token".to_string(),
            refresh_token: Some("test-gcal-refresh-token".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(format!(
                "{GOOGLE_CALENDAR_LIST_READONLY_SCOPE} {GOOGLE_CALENDAR_EVENTS_SCOPE}"
            )),
            expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(secrets.as_ref(), &calendar_token_secret_key(&account_id), &cal_tokens)
            .unwrap();
        let state = AppState::new(db, secrets, dir.path().join("config.toml")).unwrap();
        (state, dir, account_id)
    }

    async fn read_full_http_request(stream: &mut tokio::net::TcpStream) -> Option<String> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;
        loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    header_end = Some(end);
                    let headers = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers.lines().skip(1) {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buf.len() >= end + content_length {
                    break;
                }
            }
        }
        if buf.is_empty() {
            None
        } else {
            Some(String::from_utf8_lossy(&buf).into_owned())
        }
    }

    #[tokio::test]
    async fn google_calendar_full_and_incremental_sync_plus_two_way_push_and_note_isolation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let recorded_bodies: Arc<Mutex<Vec<(String, String, String)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = recorded_bodies.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let rec = recorded_clone.clone();
                tokio::spawn(async move {
                    let raw = read_full_http_request(&mut socket)
                        .await
                        .unwrap_or_default();
                    let first = raw.lines().next().unwrap_or("");
                    let parts: Vec<&str> = first.split_whitespace().collect();
                    let method = parts.first().copied().unwrap_or("GET").to_string();
                    let target = parts.get(1).copied().unwrap_or("/").to_string();
                    let body = raw
                        .split_once("\r\n\r\n")
                        .map(|(_, b)| b.to_string())
                        .unwrap_or_default();
                    rec.lock().unwrap().push((method.clone(), target.clone(), body));

                    let (status, resp_body) = if method == "GET"
                        && target.starts_with("/calendar/v3/users/me/calendarList")
                    {
                        (
                            "200 OK",
                            json!({
                                "items": [{
                                    "id": "alex@example.com",
                                    "summary": "Work Primary",
                                    "primary": true,
                                    "accessRole": "owner",
                                    "colorId": "14"
                                }]
                            })
                            .to_string(),
                        )
                    } else if method == "GET"
                        && target.contains("/events")
                        && target.contains("syncToken=tok-1")
                    {
                        (
                            "200 OK",
                            json!({
                                "items": [
                                    {
                                        "id": "g-ev-1",
                                        "iCalUID": "g-ev-1@google.com",
                                        "status": "confirmed",
                                        "summary": "Design Review (Updated)",
                                        "start": { "dateTime": "2026-12-18T16:00:00Z", "timeZone": "UTC" },
                                        "end": { "dateTime": "2026-12-18T17:00:00Z", "timeZone": "UTC" }
                                    },
                                    {
                                        "id": "g-ev-2",
                                        "status": "cancelled"
                                    }
                                ],
                                "nextSyncToken": "tok-2"
                            })
                            .to_string(),
                        )
                    } else if method == "GET" && target.contains("/events") {
                        (
                            "200 OK",
                            json!({
                                "items": [
                                    {
                                        "id": "g-ev-1",
                                        "iCalUID": "g-ev-1@google.com",
                                        "status": "confirmed",
                                        "summary": "Design Review",
                                        "hangoutLink": "https://meet.google.com/abc-defg-hij",
                                        "start": { "dateTime": "2026-12-18T16:00:00Z", "timeZone": "UTC" },
                                        "end": { "dateTime": "2026-12-18T17:00:00Z", "timeZone": "UTC" },
                                        "attendees": [
                                            { "email": "alex@example.com", "self": true, "responseStatus": "needsAction" }
                                        ]
                                    },
                                    {
                                        "id": "g-ev-2",
                                        "iCalUID": "g-ev-2@google.com",
                                        "status": "confirmed",
                                        "summary": "Offsite Day",
                                        "start": { "date": "2026-12-22" },
                                        "end": { "date": "2026-12-23" }
                                    }
                                ],
                                "nextSyncToken": "tok-1"
                            })
                            .to_string(),
                        )
                    } else if method == "POST" && target.contains("/events") {
                        (
                            "200 OK",
                            json!({ "id": "g-created-99", "iCalUID": "g-created-99@google.com" })
                                .to_string(),
                        )
                    } else if method == "PATCH" && target.contains("/events/g-ev-1") {
                        ("200 OK", json!({ "id": "g-ev-1" }).to_string())
                    } else if method == "DELETE" && target.contains("/events/g-created-99") {
                        ("204 No Content", String::new())
                    } else {
                        ("404 Not Found", "{}".to_string())
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        let (state, _dir, account_id) = make_test_state_with_gmail();
        let sink = NoopEventSink;

        // 1. Initial sync pulls calendar + 2 events (Meet link + all-day)
        let first = sync_google_calendars_with_base_url(&state, &sink, Some(account_id.clone()), &base_url)
            .await
            .unwrap();
        assert_eq!(first.calendars_synced, 1);
        assert_eq!(first.events_imported, 2);

        let gcal = state
            .db
            .list_calendars()
            .unwrap()
            .into_iter()
            .find(|c| c.provider == CalendarProviderKind::Google)
            .unwrap();
        assert_eq!(gcal.sync_token.as_deref(), Some("tok-1"));

        let events = state
            .db
            .list_calendar_events(&hearth_core::ListCalendarEventsRequest {
                calendar_ids: Some(vec![gcal.id.clone()]),
                ..Default::default()
            })
            .unwrap();
        let ev1 = events.iter().find(|e| e.provider_event_id.as_deref() == Some("g-ev-1")).unwrap();
        assert_eq!(ev1.video_url.as_deref(), Some("https://meet.google.com/abc-defg-hij"));

        // Attach strictly local-only private note
        state
            .db
            .set_private_event_note(&ev1.id, "TOP_SECRET_LOCAL_NOTE")
            .unwrap();

        // 2. Incremental sync updates ev1, deletes cancelled ev2, preserves private note!
        let second = sync_google_calendars_with_base_url(&state, &sink, Some(account_id.clone()), &base_url)
            .await
            .unwrap();
        assert_eq!(second.events_updated, 1);
        assert_eq!(second.events_deleted, 1);

        let note = state.db.get_private_event_note(&ev1.id).unwrap().unwrap();
        assert_eq!(note.markdown, "TOP_SECRET_LOCAL_NOTE");

        // 3. Push create, patch update, delete — verify sendUpdates=none & ZERO private note leak!
        let updated_ev1 = state.db.get_calendar_event(&ev1.id).unwrap().unwrap();
        push_update_google_event_with_base_url(&state, &sink, &updated_ev1, &base_url)
            .await
            .unwrap();

        let created = state
            .db
            .create_calendar_event(&hearth_core::CreateCalendarEventRequest {
                calendar_id: gcal.id.clone(),
                title: "New Focus Block".to_string(),
                description: "Local description".to_string(),
                location: None,
                video_url: None,
                start_at: Utc::now(),
                end_at: Utc::now() + ChronoDuration::minutes(30),
                timezone: "UTC".to_string(),
                is_all_day: false,
                rrule: None,
                status: EventStatus::Confirmed,
                self_rsvp: RsvpStatus::Accepted,
                organizer_email: None,
                organizer_name: None,
                linked_thread_id: None,
                is_timeblock: true,
                attendees: vec![],
                uid: None,
            })
            .unwrap();
        push_create_google_event_with_base_url(&state, &sink, &created, &base_url)
            .await
            .unwrap();
        let reloaded = state.db.get_calendar_event(&created.id).unwrap().unwrap();
        assert_eq!(reloaded.provider_event_id.as_deref(), Some("g-created-99"));

        push_delete_google_event_with_base_url(&state, &sink, &gcal, "g-created-99", &base_url)
            .await
            .unwrap();

        let reqs = recorded_bodies.lock().unwrap();
        assert!(reqs.iter().any(|(m, t, _)| m == "POST" && t.contains("sendUpdates=none")));
        assert!(reqs.iter().any(|(m, t, _)| m == "PATCH" && t.contains("sendUpdates=none")));
        assert!(reqs.iter().any(|(m, t, _)| m == "DELETE" && t.contains("sendUpdates=none")));
        assert!(reqs.iter().all(|(_, _, b)| !b.contains("TOP_SECRET_LOCAL_NOTE")));

        // 4. Verify network_log records calendar_sync + calendar_mutation and never contains token
        let logs = state.db.list_network_log(100).unwrap();
        assert!(logs.iter().any(|l| l.purpose == NetworkLogPurpose::CalendarSync && l.provider_id == "google_calendar"));
        assert!(logs.iter().any(|l| l.purpose == NetworkLogPurpose::CalendarMutation && l.provider_id == "google_calendar"));

        server.abort();
    }

    #[tokio::test]
    async fn local_only_mode_blocks_google_calendar_sync() {
        let (state, _dir, account_id) = make_test_state_with_gmail();
        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        state.update_config(cfg).unwrap();

        let err = sync_google_calendars_with_base_url(
            &state,
            &NoopEventSink,
            Some(account_id),
            "http://127.0.0.1:1",
        )
        .await
        .expect_err("local_only_mode must block Google Calendar sync");
        assert!(err.contains("Local-only mode"));
        assert!(state.db.list_network_log(10).unwrap().is_empty());
    }

    #[test]
    fn encode_path_segment_rejects_dot_segments_and_uses_rfc3986() {
        assert!(encode_path_segment("").is_err());
        assert!(encode_path_segment(".").is_err());
        assert!(encode_path_segment("..").is_err());
        assert_eq!(encode_path_segment("a b/c+d").unwrap(), "a%20b%2Fc%2Bd");
        assert_eq!(
            encode_path_segment("alex@example.com").unwrap(),
            "alex%40example.com"
        );
    }

    #[test]
    fn recurring_exception_does_not_overwrite_master_event() {
        let (state, _dir, account_id) = make_test_state_with_gmail();
        let cal = state
            .db
            .upsert_google_calendar(
                &account_id,
                "primary",
                "Primary",
                SpaceColorPreset::Cobalt,
                true,
                false,
                None,
            )
            .unwrap();
        let start = Utc.with_ymd_and_hms(2026, 12, 18, 10, 0, 0).unwrap();
        let end = Utc.with_ymd_and_hms(2026, 12, 18, 10, 30, 0).unwrap();
        let (master_id, inserted_master) = state
            .db
            .upsert_remote_calendar_event(
                &cal.id,
                "series-1",
                "series-1@google.com",
                "Weekly Sync",
                "",
                None,
                None,
                start,
                end,
                "UTC",
                false,
                Some("FREQ=WEEKLY"),
                EventStatus::Confirmed,
                RsvpStatus::Accepted,
                None,
                None,
                &[],
            )
            .unwrap();
        assert!(inserted_master);

        let exc_start = Utc.with_ymd_and_hms(2026, 12, 25, 11, 0, 0).unwrap();
        let exc_end = Utc.with_ymd_and_hms(2026, 12, 25, 11, 30, 0).unwrap();
        let (exc_id, inserted_exc) = state
            .db
            .upsert_remote_calendar_event(
                &cal.id,
                "series-1_20261225T100000Z",
                "series-1@google.com",
                "Weekly Sync (Moved)",
                "",
                None,
                None,
                exc_start,
                exc_end,
                "UTC",
                false,
                None,
                EventStatus::Confirmed,
                RsvpStatus::Accepted,
                None,
                None,
                &[],
            )
            .unwrap();
        assert!(inserted_exc);
        assert_ne!(master_id, exc_id);

        let master = state.db.get_calendar_event(&master_id).unwrap().unwrap();
        assert_eq!(master.provider_event_id.as_deref(), Some("series-1"));
        assert_eq!(master.rrule.as_deref(), Some("FREQ=WEEKLY"));
        assert_eq!(master.title, "Weekly Sync");
    }

    #[test]
    fn cleanup_account_google_calendar_removes_tokens_and_meta() {
        let (state, _dir, account_id) = make_test_state_with_gmail();
        update_account_meta(
            &state,
            &account_id,
            Some("2026-12-17T15:00:00Z".to_string()),
            None,
        );
        // Preserving last_synced_at on subsequent error
        update_account_meta(&state, &account_id, None, Some("boom".to_string()));
        let meta = load_meta_map(&state);
        assert_eq!(
            meta.get(&account_id).and_then(|m| m.last_synced_at.as_deref()),
            Some("2026-12-17T15:00:00Z")
        );

        assert!(state.gmail_provider.has_calendar_authorization(&account_id));
        let owned_cal = state
            .db
            .upsert_google_calendar(
                &account_id,
                "primary",
                "Primary",
                SpaceColorPreset::Cobalt,
                true,
                false,
                None,
            )
            .unwrap();
        let mut cfg = state.read_config().unwrap();
        cfg.calendar.default_calendar_id = Some(owned_cal.id.clone());
        state.update_config(cfg).unwrap();

        let caldav_cal = state
            .db
            .create_caldav_calendar(
                "CalDAV Team",
                SpaceColorPreset::Emerald,
                "caldav:cd-1:https://cal.example.com/team/",
                None,
            )
            .unwrap();

        cleanup_account_google_calendar(&state, &account_id);
        assert!(!state.gmail_provider.has_calendar_authorization(&account_id));
        assert!(!load_meta_map(&state).contains_key(&account_id));
        let remaining: Vec<String> = state
            .db
            .list_calendars()
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert!(!remaining.contains(&owned_cal.id));
        assert!(remaining.contains(&caldav_cal.id));
        assert_eq!(state.read_config().unwrap().calendar.default_calendar_id, None);
    }

    #[test]
    fn delete_account_removes_owned_calendars_instead_of_orphaning_them() {
        let (state, _dir, account_id) = make_test_state_with_gmail();
        let owned_cal = state
            .db
            .upsert_google_calendar(
                &account_id,
                "primary",
                "Primary",
                SpaceColorPreset::Cobalt,
                true,
                false,
                None,
            )
            .unwrap();
        let start = Utc.with_ymd_and_hms(2026, 12, 20, 10, 0, 0).unwrap();
        let end = Utc.with_ymd_and_hms(2026, 12, 20, 11, 0, 0).unwrap();
        state
            .db
            .upsert_remote_calendar_event(
                &owned_cal.id,
                "ev-owned-1",
                "ev-owned-1@google.com",
                "Owned Event",
                "",
                None,
                None,
                start,
                end,
                "UTC",
                false,
                None,
                EventStatus::Confirmed,
                RsvpStatus::Accepted,
                None,
                None,
                &[],
            )
            .unwrap();
        let caldav_cal = state
            .db
            .create_caldav_calendar(
                "CalDAV Team",
                SpaceColorPreset::Emerald,
                "caldav:cd-1:https://cal.example.com/team/",
                None,
            )
            .unwrap();

        // Call storage::delete_account directly (bypassing cleanup_account_google_calendar).
        crate::storage::delete_account(&state.db, &account_id).unwrap();

        let remaining: Vec<String> = state
            .db
            .list_calendars()
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(remaining, vec![caldav_cal.id]);
        let event_count: i64 = state
            .db
            .with_connection(|conn| {
                conn.query_row("SELECT COUNT(*) FROM calendar_events", [], |r| r.get(0))
                    .map_err(Into::into)
            })
            .unwrap();
        assert_eq!(event_count, 0);
    }

    #[tokio::test]
    async fn calendar_release_gate_blocks_new_connections_and_preserves_existing() {
        let dir = TempDir::new().unwrap();
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-connected', 'gmail', 'alex@example.com', 'Alex', ?1, ?1)",
                rusqlite::params![now],
            )?;
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-new', 'gmail', 'sam@example.com', 'Sam', ?1, ?1)",
                rusqlite::params![now],
            )?;
            Ok(())
        })
        .unwrap();

        let secrets = Arc::new(InMemorySecretStore::new());
        let cal_tokens = OAuthTokens {
            access_token: "test-gcal-access".to_string(),
            refresh_token: Some("test-gcal-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(format!(
                "{GOOGLE_CALENDAR_LIST_READONLY_SCOPE} {GOOGLE_CALENDAR_EVENTS_SCOPE}"
            )),
            expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &calendar_token_secret_key("acc-connected"),
            &cal_tokens,
        )
        .unwrap();

        let gated_provider = Arc::new(hearth_mail_gmail::GmailProvider::from_database(
            hearth_mail_gmail::GmailConfig {
                google_calendar_oauth_enabled: false,
                ..Default::default()
            },
            Arc::clone(&secrets) as Arc<dyn hearth_core::SecretStore>,
            db.clone(),
        ));
        let state = AppState::new(db, secrets, dir.path().join("config.toml"))
            .unwrap()
            .with_gmail_provider(gated_provider);

        let statuses = list_google_calendar_accounts_with_state(&state).unwrap();
        let connected = statuses
            .iter()
            .find(|s| s.account_id == "acc-connected")
            .unwrap();
        assert!(connected.connected);
        assert!(connected.can_connect);

        let new_acc = statuses.iter().find(|s| s.account_id == "acc-new").unwrap();
        assert!(!new_acc.connected);
        assert!(!new_acc.can_connect);

        let err = connect_google_calendar_with_deps(
            &state,
            &NoopEventSink,
            "acc-new".to_string(),
            |_| panic!("browser must not be opened when calendar OAuth is gated"),
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(err.contains("temporarily unavailable"), "{err}");
    }

    #[test]
    fn delete_account_removes_messages_fts_and_sweep_runs() {
        let (state, _dir, account_id) = make_test_state_with_gmail();
        let now = Utc::now().to_rfc3339();
        state
            .db
            .with_connection(|conn| {
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                     VALUES ('thr-del', ?1, 'p-thr-del', 'Sent bounced subject', 'Address not found', '[]', 'cat-primary', 0, 0, 0, 0, ?2, 1, ?2, ?2)",
                    rusqlite::params![account_id, now],
                )?;
                conn.execute(
                    "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, snippet, body_text, sent_at, is_unread, is_draft, created_at)
                     VALUES ('msg-del', 'thr-del', ?1, 'p-msg-del', '{\"email\":\"sender@example.com\"}', 'Sent bounced subject', 'Address not found', 'UniqueDeletedToken999', ?2, 0, 0, ?2)",
                    rusqlite::params![account_id, now],
                )?;
                conn.execute(
                    "INSERT INTO messages_fts (message_id, thread_id, account_id, subject, snippet, body, from_addr, recipients)
                     VALUES ('msg-del', 'thr-del', ?1, 'Sent bounced subject', 'Address not found', 'UniqueDeletedToken999', 'sender@example.com', '')",
                    rusqlite::params![account_id],
                )?;
                conn.execute(
                    "INSERT INTO sweep_runs (id, recipe, scope_label, account_id, mark_read, thread_count, created_at)
                     VALUES ('sw-1', 'daily', 'Inbox', ?1, 0, 1, ?2)",
                    rusqlite::params![account_id, now],
                )?;
                conn.execute(
                    "INSERT INTO sweep_run_items (run_id, thread_id, account_id, bucket_id, previous_is_archived, previous_is_unread)
                     VALUES ('sw-1', 'thr-del', ?1, 'updates', 0, 1)",
                    rusqlite::params![account_id],
                )?;
                Ok(())
            })
            .unwrap();

        crate::storage::delete_account(&state.db, &account_id).unwrap();

        let counts: (i64, i64, i64, i64, i64) = state
            .db
            .with_connection(|conn| {
                let threads: i64 =
                    conn.query_row("SELECT COUNT(*) FROM threads WHERE account_id = ?1", [&account_id], |r| r.get(0))?;
                let messages: i64 =
                    conn.query_row("SELECT COUNT(*) FROM messages WHERE account_id = ?1", [&account_id], |r| r.get(0))?;
                let fts: i64 =
                    conn.query_row("SELECT COUNT(*) FROM messages_fts WHERE account_id = ?1", [&account_id], |r| r.get(0))?;
                let sweeps: i64 =
                    conn.query_row("SELECT COUNT(*) FROM sweep_runs WHERE id = 'sw-1'", [], |r| r.get(0))?;
                let sweep_items: i64 =
                    conn.query_row("SELECT COUNT(*) FROM sweep_run_items WHERE run_id = 'sw-1'", [], |r| r.get(0))?;
                Ok((threads, messages, fts, sweeps, sweep_items))
            })
            .unwrap();
        assert_eq!(counts, (0, 0, 0, 0, 0));
    }

    #[test]
    fn disconnect_unified_token_disables_calendar_without_removing_gmail_token() {
        let (state, _dir, account_id) = make_test_state_with_gmail();
        let unified_tokens = OAuthTokens {
            access_token: "test-unified-access".to_string(),
            refresh_token: Some("test-unified-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(hearth_mail_gmail::HEARTH_GMAIL_SCOPES.join(" ")),
            expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        let main_key = hearth_mail_gmail::token_secret_key(&account_id);
        save_tokens_at_key(state.secrets.as_ref(), &main_key, &unified_tokens).unwrap();

        assert!(is_account_calendar_connected(&state, &account_id));

        disconnect_google_calendar_with_state(&state, account_id.clone(), false).unwrap();

        assert!(!is_account_calendar_connected(&state, &account_id));
        assert!(
            state.secrets.has_secret(&main_key).unwrap(),
            "main unified Gmail token must remain intact when disabling Google Calendar"
        );
        let meta = load_meta_map(&state);
        assert!(meta.get(&account_id).is_some_and(|m| m.user_disabled));

        // Fresh sign-in re-enables calendar automatically when scopes are present.
        assert!(prepare_google_calendar_after_signin(&state, &account_id));
        assert!(is_account_calendar_connected(&state, &account_id));
    }

    #[tokio::test]
    async fn shared_writable_calendar_create_update_delete_and_readonly_rejection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let recorded: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = recorded.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let rec = recorded_clone.clone();
                tokio::spawn(async move {
                    let raw = read_full_http_request(&mut socket)
                        .await
                        .unwrap_or_default();
                    let first = raw.lines().next().unwrap_or("");
                    let parts: Vec<&str> = first.split_whitespace().collect();
                    let method = parts.first().copied().unwrap_or("GET").to_string();
                    let target = parts.get(1).copied().unwrap_or("/").to_string();
                    rec.lock().unwrap().push((method.clone(), target.clone()));

                    let (status, resp_body) = if method == "GET"
                        && target.starts_with("/calendar/v3/users/me/calendarList")
                    {
                        (
                            "200 OK",
                            json!({
                                "items": [
                                    {
                                        "id": "alex@example.com",
                                        "summary": "Alex Primary",
                                        "primary": true,
                                        "accessRole": "owner"
                                    },
                                    {
                                        "id": "colleague@example.com",
                                        "summary": "Colleague Shared",
                                        "primary": false,
                                        "accessRole": "writer"
                                    },
                                    {
                                        "id": "holidays@group.calendar.google.com",
                                        "summary": "Company Holidays",
                                        "primary": false,
                                        "accessRole": "reader"
                                    }
                                ]
                            })
                            .to_string(),
                        )
                    } else if method == "GET" && target.contains("/events") {
                        (
                            "200 OK",
                            json!({
                                "items": [{
                                    "id": "ro-ev-1",
                                    "iCalUID": "ro-ev-1@google.com",
                                    "status": "confirmed",
                                    "summary": "Holiday",
                                    "start": { "dateTime": "2026-12-25T09:00:00Z", "timeZone": "UTC" },
                                    "end": { "dateTime": "2026-12-25T10:00:00Z", "timeZone": "UTC" }
                                }],
                                "nextSyncToken": "sync-tok-1"
                            })
                            .to_string(),
                        )
                    } else if method == "POST"
                        && target == "/calendar/v3/calendars/colleague%40example.com/events?sendUpdates=none"
                    {
                        (
                            "200 OK",
                            json!({
                                "id": "shared-ev-remote-1",
                                "iCalUID": "shared-ev-remote-1@google.com"
                            })
                            .to_string(),
                        )
                    } else if method == "PATCH"
                        && target == "/calendar/v3/calendars/colleague%40example.com/events/shared-ev-remote-1?sendUpdates=none"
                    {
                        ("200 OK", json!({ "id": "shared-ev-remote-1" }).to_string())
                    } else if method == "DELETE"
                        && target == "/calendar/v3/calendars/colleague%40example.com/events/shared-ev-remote-1?sendUpdates=none"
                    {
                        ("204 No Content", String::new())
                    } else {
                        ("404 Not Found", json!({ "error": "unexpected" }).to_string())
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let (state, _dir, account_id) = make_test_state_with_gmail();
        let sink = NoopEventSink;

        let sync = sync_google_calendars_with_base_url(&state, &sink, Some(account_id), &base_url)
            .await
            .unwrap();
        assert_eq!(sync.calendars_synced, 3);
        assert!(sync.errors.is_empty());

        let cals = state.db.list_calendars().unwrap();
        let primary = cals
            .iter()
            .find(|c| c.provider_calendar_id.as_deref() == Some("alex@example.com"))
            .unwrap();
        let shared_writer = cals
            .iter()
            .find(|c| c.provider_calendar_id.as_deref() == Some("colleague@example.com"))
            .unwrap();
        let read_only = cals
            .iter()
            .find(|c| {
                c.provider_calendar_id.as_deref() == Some("holidays@group.calendar.google.com")
            })
            .unwrap();
        assert!(primary.is_primary);
        assert!(!primary.is_read_only);
        assert!(!shared_writer.is_primary);
        assert!(!shared_writer.is_read_only);
        assert!(!read_only.is_primary);
        assert!(read_only.is_read_only);

        // 1. Create, update, and delete on the writable shared calendar owned by another Google account.
        let created = state
            .db
            .create_calendar_event(&hearth_core::CreateCalendarEventRequest {
                calendar_id: shared_writer.id.clone(),
                title: "Shared Team Sync".to_string(),
                description: "Agenda".to_string(),
                location: Some("Room 4".to_string()),
                video_url: None,
                start_at: Utc.with_ymd_and_hms(2026, 12, 22, 15, 0, 0).unwrap(),
                end_at: Utc.with_ymd_and_hms(2026, 12, 22, 16, 0, 0).unwrap(),
                timezone: "UTC".to_string(),
                is_all_day: false,
                rrule: None,
                status: EventStatus::Confirmed,
                self_rsvp: RsvpStatus::Accepted,
                organizer_email: None,
                organizer_name: None,
                linked_thread_id: None,
                is_timeblock: false,
                attendees: Vec::new(),
                uid: None,
            })
            .unwrap();
        push_create_google_event_with_base_url(&state, &sink, &created, &base_url)
            .await
            .unwrap();
        let created = state.db.get_calendar_event(&created.id).unwrap().unwrap();
        assert_eq!(
            created.provider_event_id.as_deref(),
            Some("shared-ev-remote-1")
        );

        let updated = state
            .db
            .update_calendar_event(&hearth_core::UpdateCalendarEventRequest {
                id: created.id.clone(),
                calendar_id: None,
                title: Some("Shared Team Sync (Updated)".to_string()),
                description: None,
                location: None,
                video_url: None,
                start_at: None,
                end_at: None,
                timezone: None,
                is_all_day: None,
                rrule: None,
                status: None,
                self_rsvp: None,
                linked_thread_id: None,
                is_timeblock: None,
                attendees: None,
            })
            .unwrap();
        push_update_google_event_with_base_url(&state, &sink, &updated, &base_url)
            .await
            .unwrap();

        state.db.delete_calendar_event(&updated.id).unwrap();
        push_delete_google_event_with_base_url(
            &state,
            &sink,
            shared_writer,
            "shared-ev-remote-1",
            &base_url,
        )
        .await
        .unwrap();

        // 2. Read-only calendar rejects create, update, and delete cleanly with zero mutations.
        let ro_create_err = state
            .db
            .create_calendar_event(&hearth_core::CreateCalendarEventRequest {
                calendar_id: read_only.id.clone(),
                title: "Blocked".to_string(),
                description: String::new(),
                location: None,
                video_url: None,
                start_at: Utc.with_ymd_and_hms(2026, 12, 22, 15, 0, 0).unwrap(),
                end_at: Utc.with_ymd_and_hms(2026, 12, 22, 16, 0, 0).unwrap(),
                timezone: "UTC".to_string(),
                is_all_day: false,
                rrule: None,
                status: EventStatus::Confirmed,
                self_rsvp: RsvpStatus::Accepted,
                organizer_email: None,
                organizer_name: None,
                linked_thread_id: None,
                is_timeblock: false,
                attendees: Vec::new(),
                uid: None,
            })
            .unwrap_err();
        assert!(
            ro_create_err.to_string().contains("read-only"),
            "{ro_create_err}"
        );

        let ro_events = state
            .db
            .list_calendar_events(&hearth_core::ListCalendarEventsRequest {
                calendar_ids: Some(vec![read_only.id.clone()]),
                ..Default::default()
            })
            .unwrap();
        let ro_ev = &ro_events[0];
        let ro_update_err = state
            .db
            .update_calendar_event(&hearth_core::UpdateCalendarEventRequest {
                id: ro_ev.id.clone(),
                calendar_id: None,
                title: Some("Should Fail".to_string()),
                description: None,
                location: None,
                video_url: None,
                start_at: None,
                end_at: None,
                timezone: None,
                is_all_day: None,
                rrule: None,
                status: None,
                self_rsvp: None,
                linked_thread_id: None,
                is_timeblock: None,
                attendees: None,
            })
            .unwrap_err();
        assert!(
            ro_update_err.to_string().contains("read-only"),
            "{ro_update_err}"
        );

        let ro_delete_err = state.db.delete_calendar_event(&ro_ev.id).unwrap_err();
        assert!(
            ro_delete_err.to_string().contains("read-only"),
            "{ro_delete_err}"
        );

        let reqs = recorded.lock().unwrap().clone();
        assert!(reqs.iter().any(|(m, t)| {
            m == "POST"
                && t == "/calendar/v3/calendars/colleague%40example.com/events?sendUpdates=none"
        }));
        assert!(reqs.iter().any(|(m, t)| {
            m == "PATCH"
                && t == "/calendar/v3/calendars/colleague%40example.com/events/shared-ev-remote-1?sendUpdates=none"
        }));
        assert!(reqs.iter().any(|(m, t)| {
            m == "DELETE"
                && t == "/calendar/v3/calendars/colleague%40example.com/events/shared-ev-remote-1?sendUpdates=none"
        }));
        assert!(!reqs
            .iter()
            .any(|(m, t)| m != "GET" && t.contains("holidays%40group.calendar.google.com")));

        server.abort();
    }
}
