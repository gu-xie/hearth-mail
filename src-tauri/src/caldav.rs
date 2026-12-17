//! Direct RFC 4791 CalDAV client (iCloud, Fastmail, Nextcloud, Custom URL).
//!
//! Security & privacy invariants:
//! - Direct connection from this device to the user's CalDAV server (zero Hearth servers).
//! - App passwords live exclusively in macOS Keychain / Windows Credential Manager
//!   (`hearth.caldav.<account_id>.password`), never in `config.toml`, SQLite, or logs.
//! - `reqwest::redirect::Policy::none()` — never leaks credentials across redirects.
//! - Strictly honors `privacy.local_only_mode` (zero outbound requests when enabled).
//! - Logs every outbound HTTP request to `network_log` (`purpose = calendar_sync` /
//!   `calendar_mutation`) with zero secrets or event content.
//! - Never uploads local-only `private_event_notes`.

use std::time::{Duration, Instant};

use chrono::Utc;
use hearth_core::{
    base64_encode_standard, caldav_password_secret_key, normalize_app_password, redact_secret,
    validate_caldav_server_url, CalDavAccountConfig, CalDavPreset, CalendarProviderKind,
    ImportIcsRequest, NetworkLogEntry, NetworkLogPurpose, SpaceColorPreset, UpdateCalendarRequest,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use crate::commands::{err_str, HearthEventSink};
use crate::events::{ConfigUpdatedEvent, NetworkLoggedEvent};
use crate::state::AppState;

const CALDAV_TIMEOUT_SECS: u64 = 20;
const MAX_CALDAV_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

const PROPFIND_DISCOVERY_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
  <d:prop>
    <d:current-user-principal/>
    <c:calendar-home-set/>
    <d:resourcetype/>
    <d:displayname/>
    <cs:getctag/>
  </d:prop>
</d:propfind>"#;

const REPORT_EVENTS_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT"/>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestCalDavRequest {
    pub preset: CalDavPreset,
    pub server_url: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredCalDavCalendar {
    pub href: String,
    pub display_name: String,
    pub ctag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalDavTestResult {
    pub ok: bool,
    pub server_host: String,
    pub calendars_found: Vec<DiscoveredCalDavCalendar>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectCalDavRequest {
    pub preset: CalDavPreset,
    pub display_name: String,
    pub server_url: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalDavAccountSummary {
    pub id: String,
    pub preset: CalDavPreset,
    pub display_name: String,
    pub server_url: String,
    pub username: String,
    pub enabled: bool,
    pub has_password: bool,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalDavSyncResult {
    pub accounts_synced: usize,
    pub calendars_synced: usize,
    pub events_imported: usize,
    pub events_updated: usize,
    pub errors: Vec<String>,
}

fn build_caldav_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(CALDAV_TIMEOUT_SECS))
        .user_agent("HearthMail/CalDAV")
        .build()
        .map_err(|e| format!("failed to build CalDAV HTTP client: {e}"))
}

fn ensure_not_local_only(state: &AppState) -> Result<(), String> {
    let cfg = state.read_config()?;
    if cfg.privacy.local_only_mode {
        return Err(
            "Local-only mode is enabled in Privacy settings — remote CalDAV sync is blocked."
                .to_string(),
        );
    }
    Ok(())
}

fn basic_auth_header(username: &str, password: &str) -> String {
    let raw = format!("{username}:{password}");
    format!("Basic {}", base64_encode_standard(raw.as_bytes()))
}

fn is_allowed_caldav_followup_url(base: &Url, candidate: &Url, preset: CalDavPreset) -> bool {
    if !candidate.username().is_empty() || candidate.password().is_some() {
        return false;
    }
    if candidate.scheme() != base.scheme() {
        return false;
    }
    let (Some(base_host), Some(cand_host)) = (base.host_str(), candidate.host_str()) else {
        return false;
    };
    if base_host.eq_ignore_ascii_case(cand_host)
        && base.port_or_known_default() == candidate.port_or_known_default()
    {
        return true;
    }
    // iCloud CalDAV discovery redirects principal/home URLs from `caldav.icloud.com`
    // to partition hosts like `p42-caldav.icloud.com` over HTTPS port 443.
    let base_lower = base_host.to_ascii_lowercase();
    let cand_lower = cand_host.to_ascii_lowercase();
    let base_is_icloud = base_lower == "icloud.com" || base_lower.ends_with(".icloud.com");
    preset == CalDavPreset::ICloud
        && base_is_icloud
        && candidate.scheme() == "https"
        && candidate.port_or_known_default() == Some(443)
        && cand_lower.ends_with(".icloud.com")
}

fn resolve_href(base: &Url, href: &str, preset: CalDavPreset) -> Option<Url> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = base.join(trimmed).ok()?;
    if is_allowed_caldav_followup_url(base, &resolved, preset) {
        Some(resolved)
    } else {
        None
    }
}

struct CalDavNetLog<'a> {
    purpose: NetworkLogPurpose,
    preset: CalDavPreset,
    method: &'a str,
    url: &'a Url,
    status_code: Option<u16>,
    bytes_sent: u64,
    bytes_received: u64,
    duration_ms: u64,
    error: Option<String>,
}

fn log_caldav_network_call(
    state: &AppState,
    sink: &dyn HearthEventSink,
    log: CalDavNetLog<'_>,
) {
    let host = match log.url.port() {
        Some(port) => format!("{}:{port}", log.url.host_str().unwrap_or("unknown")),
        None => log.url.host_str().unwrap_or("unknown").to_string(),
    };
    let entry = NetworkLogEntry {
        id: Uuid::new_v4().to_string(),
        purpose: log.purpose,
        provider_id: format!("caldav:{}", log.preset.as_str()),
        method: log.method.to_string(),
        host,
        path: log.url.path().to_string(),
        status_code: log.status_code,
        bytes_sent: log.bytes_sent,
        bytes_received: log.bytes_received,
        duration_ms: log.duration_ms,
        user_approved: true,
        error: log.error,
        throttled: log.status_code == Some(429),
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    };
    if state.db.insert_network_log(&entry).is_ok() {
        sink.emit_network_logged(NetworkLoggedEvent { entry });
    }
}

struct CalDavXmlCall<'a> {
    client: &'a reqwest::Client,
    preset: CalDavPreset,
    method: &'a str,
    url: &'a Url,
    depth: &'a str,
    username: &'a str,
    password: &'a str,
    body: &'a str,
}

async fn send_caldav_xml(
    state: &AppState,
    sink: &dyn HearthEventSink,
    call: CalDavXmlCall<'_>,
) -> Result<(u16, String), String> {
    let req_method = Method::from_bytes(call.method.as_bytes())
        .map_err(|e| format!("invalid CalDAV HTTP method: {e}"))?;
    let started = Instant::now();
    let bytes_sent = call.body.len() as u64;
    let auth = basic_auth_header(call.username, call.password);

    let resp = call
        .client
        .request(req_method, call.url.clone())
        .header("Authorization", auth)
        .header("Depth", call.depth)
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(call.body.to_string())
        .send()
        .await;

    let elapsed_ms = started.elapsed().as_millis() as u64;
    match resp {
        Ok(res) => {
            let status = res.status().as_u16();
            let raw_bytes = res.bytes().await.map_err(|e| {
                redact_secret(&format!("failed reading CalDAV response: {e}"), call.password)
            })?;
            if raw_bytes.len() > MAX_CALDAV_RESPONSE_BYTES {
                let msg = "CalDAV response exceeded maximum supported size (8 MB)".to_string();
                log_caldav_network_call(
                    state,
                    sink,
                    CalDavNetLog {
                        purpose: NetworkLogPurpose::CalendarSync,
                        preset: call.preset,
                        method: call.method,
                        url: call.url,
                        status_code: Some(status),
                        bytes_sent,
                        bytes_received: raw_bytes.len() as u64,
                        duration_ms: elapsed_ms,
                        error: Some(msg.clone()),
                    },
                );
                return Err(msg);
            }
            let text = String::from_utf8_lossy(&raw_bytes).to_string();
            let err_note = if (200..300).contains(&status) {
                None
            } else {
                Some(format!("HTTP {status}"))
            };
            log_caldav_network_call(
                state,
                sink,
                CalDavNetLog {
                    purpose: NetworkLogPurpose::CalendarSync,
                    preset: call.preset,
                    method: call.method,
                    url: call.url,
                    status_code: Some(status),
                    bytes_sent,
                    bytes_received: raw_bytes.len() as u64,
                    duration_ms: elapsed_ms,
                    error: err_note,
                },
            );
            Ok((status, text))
        }
        Err(err) => {
            let clean = redact_secret(&format!("CalDAV request failed: {err}"), call.password);
            log_caldav_network_call(
                state,
                sink,
                CalDavNetLog {
                    purpose: NetworkLogPurpose::CalendarSync,
                    preset: call.preset,
                    method: call.method,
                    url: call.url,
                    status_code: None,
                    bytes_sent,
                    bytes_received: 0,
                    duration_ms: elapsed_ms,
                    error: Some(clean.clone()),
                },
            );
            Err(clean)
        }
    }
}

fn decode_xml_entities(input: &str) -> String {
    let trimmed = input.trim();
    if let Some(rest) = trimmed.strip_prefix("<![CDATA[") {
        // XML CDATA sections carry literal character data without entity decoding.
        return rest.strip_suffix("]]>").unwrap_or(rest).to_string();
    }
    input
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#13;", "\r")
        .replace("&#10;", "\n")
        .replace("&#x0D;", "\r")
        .replace("&#x0d;", "\r")
        .replace("&#xD;", "\r")
        .replace("&#xd;", "\r")
        .replace("&#x0A;", "\n")
        .replace("&#x0a;", "\n")
        .replace("&#xA;", "\n")
        .replace("&#xa;", "\n")
        .replace("&amp;", "&")
}

/// Extracts inner contents of all XML elements whose local name matches `local_name`
/// (case-insensitive, ignoring any XML namespace prefix like `d:`, `C:`, `cal:`).
fn extract_xml_elements(xml: &str, local_name: &str) -> Vec<String> {
    let mut results = Vec::new();
    let lower = xml.to_ascii_lowercase();
    let target = local_name.to_ascii_lowercase();
    let mut pos = 0;

    while pos < xml.len() {
        let Some(open_rel) = lower[pos..].find('<') else {
            break;
        };
        let open_idx = pos + open_rel;
        let Some(gt_rel) = lower[open_idx..].find('>') else {
            break;
        };
        let gt_idx = open_idx + gt_rel;
        let tag_header = &lower[open_idx + 1..gt_idx];
        pos = gt_idx + 1;

        if tag_header.starts_with('/') || tag_header.starts_with('!') || tag_header.starts_with('?')
        {
            continue;
        }
        if tag_header.ends_with('/') {
            continue;
        }
        let raw_name = tag_header
            .split(|c: char| c.is_ascii_whitespace())
            .next()
            .unwrap_or("");
        let local = raw_name.rsplit(':').next().unwrap_or(raw_name);
        if local != target {
            continue;
        }

        // Find matching closing tag </...local_name>
        let mut search = pos;
        let mut found_end = None;
        while search < xml.len() {
            let Some(close_rel) = lower[search..].find("</") else {
                break;
            };
            let close_start = search + close_rel;
            let Some(close_gt_rel) = lower[close_start..].find('>') else {
                break;
            };
            let close_gt = close_start + close_gt_rel;
            let close_raw = lower[close_start + 2..close_gt].trim();
            let close_local = close_raw.rsplit(':').next().unwrap_or(close_raw);
            if close_local == target {
                found_end = Some((close_start, close_gt + 1));
                break;
            }
            search = close_gt + 1;
        }

        if let Some((content_end, next_pos)) = found_end {
            results.push(xml[pos..content_end].to_string());
            pos = next_pos;
        }
    }

    results
}

fn has_xml_tag(xml: &str, local_name: &str) -> bool {
    let lower = xml.to_ascii_lowercase();
    let target = local_name.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find('<') {
        let idx = pos + rel;
        let Some(gt_rel) = lower[idx..].find('>') else {
            break;
        };
        let header = lower[idx + 1..idx + gt_rel].trim().trim_end_matches('/');
        pos = idx + gt_rel + 1;
        if header.starts_with('/') || header.starts_with('!') || header.starts_with('?') {
            continue;
        }
        let raw_name = header
            .split(|c: char| c.is_ascii_whitespace())
            .next()
            .unwrap_or("");
        let local = raw_name.rsplit(':').next().unwrap_or(raw_name);
        if local == target {
            return true;
        }
    }
    false
}

fn extract_first_href_in(xml: &str, wrapper_tag: &str) -> Option<String> {
    for inner in extract_xml_elements(xml, wrapper_tag) {
        if let Some(href) = extract_xml_elements(&inner, "href").into_iter().next() {
            let decoded = decode_xml_entities(&href).trim().to_string();
            if !decoded.is_empty() {
                return Some(decoded);
            }
        }
    }
    None
}

fn parse_calendars_from_multistatus(
    xml: &str,
    base_url: &Url,
    preset: CalDavPreset,
) -> Vec<DiscoveredCalDavCalendar> {
    let mut calendars = Vec::new();
    for resp_block in extract_xml_elements(xml, "response") {
        let Some(resourcetype) = extract_xml_elements(&resp_block, "resourcetype")
            .into_iter()
            .next()
        else {
            continue;
        };
        if !has_xml_tag(&resourcetype, "calendar") {
            continue;
        }
        // Skip scheduling inbox/outbox collections.
        if has_xml_tag(&resourcetype, "schedule-inbox")
            || has_xml_tag(&resourcetype, "schedule-outbox")
        {
            continue;
        }
        let Some(raw_href) = extract_xml_elements(&resp_block, "href").into_iter().next() else {
            continue;
        };
        let decoded_href = decode_xml_entities(&raw_href).trim().to_string();
        let Some(resolved) = resolve_href(base_url, &decoded_href, preset) else {
            continue;
        };
        let display_name = extract_xml_elements(&resp_block, "displayname")
            .into_iter()
            .next()
            .map(|s| decode_xml_entities(&s).trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Calendar".to_string());
        let ctag = extract_xml_elements(&resp_block, "getctag")
            .into_iter()
            .next()
            .map(|s| decode_xml_entities(&s).trim().to_string())
            .filter(|s| !s.is_empty());

        calendars.push(DiscoveredCalDavCalendar {
            href: resolved.to_string(),
            display_name,
            ctag,
        });
    }
    calendars
}

fn extract_calendar_data_blocks(xml: &str) -> Vec<String> {
    extract_xml_elements(xml, "calendar-data")
        .into_iter()
        .map(|raw| decode_xml_entities(&raw))
        .filter(|s| s.contains("BEGIN:VEVENT"))
        .collect()
}

async fn discover_caldav_calendars(
    state: &AppState,
    sink: &dyn HearthEventSink,
    client: &reqwest::Client,
    preset: CalDavPreset,
    base_url: &Url,
    username: &str,
    password: &str,
) -> Result<Vec<DiscoveredCalDavCalendar>, String> {
    let (mut status, mut body) = send_caldav_xml(
        state,
        sink,
        CalDavXmlCall {
            client,
            preset,
            method: "PROPFIND",
            url: base_url,
            depth: "1",
            username,
            password,
            body: PROPFIND_DISCOVERY_BODY,
        },
    )
    .await?;

    // Some CalDAV servers reject Depth: 1 on the discovery root with 400/403; retry Depth: 0.
    if status == 400 || status == 403 {
        if let Ok((retry_status, retry_body)) = send_caldav_xml(
            state,
            sink,
            CalDavXmlCall {
                client,
                preset,
                method: "PROPFIND",
                url: base_url,
                depth: "0",
                username,
                password,
                body: PROPFIND_DISCOVERY_BODY,
            },
        )
        .await
        {
            if (200..300).contains(&retry_status) {
                status = retry_status;
                body = retry_body;
            }
        }
    }

    if status == 401 || status == 403 {
        return Err(
            "Authentication failed (HTTP 401/403). Verify your username and app-specific password."
                .to_string(),
        );
    }
    if !(200..300).contains(&status) {
        return Err(format!(
            "CalDAV server returned HTTP {status} during calendar discovery."
        ));
    }

    // 1. Check if base_url already directly listed calendar collections.
    let direct = parse_calendars_from_multistatus(&body, base_url, preset);
    if !direct.is_empty() {
        return Ok(direct);
    }

    // 2. Follow calendar-home-set if present directly.
    let mut home_url = extract_first_href_in(&body, "calendar-home-set")
        .and_then(|href| resolve_href(base_url, &href, preset));

    // 3. Otherwise follow current-user-principal -> calendar-home-set.
    if home_url.is_none() {
        if let Some(principal_url) = extract_first_href_in(&body, "current-user-principal")
            .and_then(|href| resolve_href(base_url, &href, preset))
        {
            let (p_status, p_body) = send_caldav_xml(
                state,
                sink,
                CalDavXmlCall {
                    client,
                    preset,
                    method: "PROPFIND",
                    url: &principal_url,
                    depth: "0",
                    username,
                    password,
                    body: PROPFIND_DISCOVERY_BODY,
                },
            )
            .await?;
            if (200..300).contains(&p_status) {
                home_url = extract_first_href_in(&p_body, "calendar-home-set")
                    .and_then(|href| resolve_href(&principal_url, &href, preset));
            }
        }
    }

    if let Some(home) = home_url {
        let (h_status, h_body) = send_caldav_xml(
            state,
            sink,
            CalDavXmlCall {
                client,
                preset,
                method: "PROPFIND",
                url: &home,
                depth: "1",
                username,
                password,
                body: PROPFIND_DISCOVERY_BODY,
            },
        )
        .await?;
        if (200..300).contains(&h_status) {
            return Ok(parse_calendars_from_multistatus(&h_body, &home, preset));
        }
    }

    Ok(Vec::new())
}

pub async fn test_caldav_connection_with_state(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: TestCalDavRequest,
) -> Result<CalDavTestResult, String> {
    ensure_not_local_only(state)?;
    let url = validate_caldav_server_url(&req.server_url).map_err(err_str)?;
    let username = req.username.trim();
    if username.is_empty() {
        return Err("CalDAV username is required.".to_string());
    }
    let password = normalize_app_password(&req.password);
    if password.is_empty() {
        return Err("CalDAV app password is required.".to_string());
    }

    let client = build_caldav_client()?;
    let calendars = discover_caldav_calendars(
        state,
        sink,
        &client,
        req.preset,
        &url,
        username,
        &password,
    )
    .await?;

    let host = url.host_str().unwrap_or("caldav").to_string();
    let msg = if calendars.is_empty() {
        format!("Connected to {host}, but no CalDAV calendars were found at this URL.")
    } else {
        format!(
            "Connected to {host} — found {} calendar{}.",
            calendars.len(),
            if calendars.len() == 1 { "" } else { "s" }
        )
    };

    Ok(CalDavTestResult {
        ok: true,
        server_host: host,
        calendars_found: calendars,
        message: msg,
    })
}

pub fn list_caldav_accounts_with_state(
    state: &AppState,
) -> Result<Vec<CalDavAccountSummary>, String> {
    let cfg = state.read_config()?;
    let mut out = Vec::with_capacity(cfg.calendar.caldav_accounts.len());
    for acc in &cfg.calendar.caldav_accounts {
        let derived_key = caldav_password_secret_key(&acc.id);
        let has_password = state
            .secrets
            .get_secret(&derived_key)
            .ok()
            .flatten()
            .is_some_and(|v| !v.is_empty());
        out.push(CalDavAccountSummary {
            id: acc.id.clone(),
            preset: acc.preset,
            display_name: acc.display_name.clone(),
            server_url: acc.server_url.clone(),
            username: acc.username.clone(),
            enabled: acc.enabled,
            has_password,
            last_synced_at: acc.last_synced_at.clone(),
            last_error: acc.last_error.clone(),
        });
    }
    Ok(out)
}

pub async fn connect_caldav_account_with_state(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ConnectCalDavRequest,
) -> Result<CalDavAccountSummary, String> {
    ensure_not_local_only(state)?;
    let url = validate_caldav_server_url(&req.server_url).map_err(err_str)?;
    let username = req.username.trim().to_string();
    if username.is_empty() {
        return Err("CalDAV username is required.".to_string());
    }
    let password = normalize_app_password(&req.password);
    if password.is_empty() {
        return Err("CalDAV app password is required.".to_string());
    }
    let display_name = if req.display_name.trim().is_empty() {
        url.host_str().unwrap_or("CalDAV").to_string()
    } else {
        req.display_name.trim().to_string()
    };

    // Verify credentials & server reachability before saving.
    let client = build_caldav_client()?;
    let _discovered = discover_caldav_calendars(
        state,
        sink,
        &client,
        req.preset,
        &url,
        &username,
        &password,
    )
    .await?;

    let account_id = format!("caldav-{}", Uuid::new_v4());
    let keychain_item = caldav_password_secret_key(&account_id);
    state
        .secrets
        .set_secret(&keychain_item, &password)
        .map_err(err_str)?;

    let mut cfg = state.read_config()?;
    cfg.calendar.caldav_accounts.push(CalDavAccountConfig {
        id: account_id.clone(),
        preset: req.preset,
        display_name: display_name.clone(),
        server_url: url.to_string(),
        username: username.clone(),
        keychain_item: keychain_item.clone(),
        enabled: true,
        last_synced_at: None,
        last_error: None,
    });
    let saved = match state.update_config(cfg) {
        Ok(saved) => saved,
        Err(err) => {
            let _ = state.secrets.delete_secret(&keychain_item);
            return Err(err);
        }
    };
    sink.emit_config_updated(ConfigUpdatedEvent { config: saved });

    // Trigger initial sync for this newly connected account.
    let _ = sync_caldav_calendars_with_state(state, sink, Some(account_id.clone())).await;

    let refreshed = list_caldav_accounts_with_state(state)?;
    refreshed
        .into_iter()
        .find(|a| a.id == account_id)
        .ok_or_else(|| "CalDAV account was saved but could not be reloaded.".to_string())
}

pub fn remove_caldav_account_with_state(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
    delete_local_calendars: bool,
) -> Result<(), String> {
    let mut cfg = state.read_config()?;
    let existing = cfg
        .calendar
        .caldav_accounts
        .iter()
        .find(|a| a.id == account_id)
        .cloned();
    if let Some(acc) = existing {
        let derived_key = caldav_password_secret_key(&acc.id);
        let _ = state.secrets.delete_secret(&derived_key);
    }
    cfg.calendar
        .caldav_accounts
        .retain(|a| a.id != account_id);
    let saved = state.update_config(cfg)?;
    sink.emit_config_updated(ConfigUpdatedEvent { config: saved });

    if delete_local_calendars {
        let prefix = format!("caldav:{account_id}:");
        if let Ok(calendars) = state.db.list_calendars() {
            for cal in calendars {
                if cal.provider == CalendarProviderKind::Caldav
                    && cal
                        .provider_calendar_id
                        .as_deref()
                        .is_some_and(|pid| pid.starts_with(&prefix))
                {
                    let _ = state.db.delete_calendar(&cal.id);
                }
            }
        }
    }
    Ok(())
}

const CALDAV_PALETTE_CYCLE: &[SpaceColorPreset] = &[
    SpaceColorPreset::Cobalt,
    SpaceColorPreset::Emerald,
    SpaceColorPreset::Teal,
    SpaceColorPreset::Violet,
    SpaceColorPreset::Amber,
    SpaceColorPreset::Rose,
];

pub async fn sync_caldav_calendars_with_state(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id_filter: Option<String>,
) -> Result<CalDavSyncResult, String> {
    ensure_not_local_only(state)?;
    let cfg = state.read_config()?;
    let targets: Vec<CalDavAccountConfig> = cfg
        .calendar
        .caldav_accounts
        .iter()
        .filter(|a| a.enabled)
        .filter(|a| {
            account_id_filter
                .as_deref()
                .map(|id| a.id == id)
                .unwrap_or(true)
        })
        .cloned()
        .collect();

    if targets.is_empty() {
        return Ok(CalDavSyncResult {
            accounts_synced: 0,
            calendars_synced: 0,
            events_imported: 0,
            events_updated: 0,
            errors: Vec::new(),
        });
    }

    let client = build_caldav_client()?;
    let mut result = CalDavSyncResult {
        accounts_synced: 0,
        calendars_synced: 0,
        events_imported: 0,
        events_updated: 0,
        errors: Vec::new(),
    };
    let mut updated_status: Vec<(String, Option<String>, Option<String>)> = Vec::new();

    for acc in &targets {
        let derived_key = caldav_password_secret_key(&acc.id);
        let password = match state.secrets.get_secret(&derived_key) {
            Ok(Some(pw)) if !pw.is_empty() => pw,
            _ => {
                let msg = format!(
                    "Missing password in OS Keychain / Credential Manager for '{}'.",
                    acc.display_name
                );
                result.errors.push(msg.clone());
                updated_status.push((acc.id.clone(), acc.last_synced_at.clone(), Some(msg)));
                continue;
            }
        };
        let base_url = match validate_caldav_server_url(&acc.server_url) {
            Ok(u) => u,
            Err(e) => {
                let msg = format!("Invalid server URL for '{}': {e}", acc.display_name);
                result.errors.push(msg.clone());
                updated_status.push((acc.id.clone(), acc.last_synced_at.clone(), Some(msg)));
                continue;
            }
        };

        let discovered = match discover_caldav_calendars(
            state,
            sink,
            &client,
            acc.preset,
            &base_url,
            &acc.username,
            &password,
        )
        .await
        {
            Ok(cals) => cals,
            Err(err) => {
                result.errors.push(format!("{}: {err}", acc.display_name));
                updated_status.push((acc.id.clone(), acc.last_synced_at.clone(), Some(err)));
                continue;
            }
        };

        let existing_calendars = state.db.list_calendars().map_err(err_str)?;
        let mut account_err: Option<String> = None;

        for (idx, remote_cal) in discovered.iter().enumerate() {
            let scoped_provider_id = format!("caldav:{}:{}", acc.id, remote_cal.href);
            let local_cal = if let Some(existing) = existing_calendars.iter().find(|c| {
                c.provider == CalendarProviderKind::Caldav
                    && c.provider_calendar_id.as_deref() == Some(scoped_provider_id.as_str())
            }) {
                if existing.name != remote_cal.display_name {
                    let safe_name: String = remote_cal.display_name.trim().chars().take(48).collect();
                    let _ = state.db.update_calendar(&UpdateCalendarRequest {
                        id: existing.id.clone(),
                        name: Some(safe_name),
                        color_preset: None,
                        is_visible: None,
                        space_id: None,
                    });
                }
                existing.clone()
            } else {
                let color = CALDAV_PALETTE_CYCLE[idx % CALDAV_PALETTE_CYCLE.len()];
                match state.db.create_caldav_calendar(
                    &remote_cal.display_name,
                    color,
                    &scoped_provider_id,
                    remote_cal.ctag.as_deref(),
                ) {
                    Ok(created) => created,
                    Err(e) => {
                        account_err = Some(e.to_string());
                        continue;
                    }
                }
            };

            let Ok(cal_url) = Url::parse(&remote_cal.href) else {
                continue;
            };
            let (status, xml) = match send_caldav_xml(
                state,
                sink,
                CalDavXmlCall {
                    client: &client,
                    preset: acc.preset,
                    method: "REPORT",
                    url: &cal_url,
                    depth: "1",
                    username: &acc.username,
                    password: &password,
                    body: REPORT_EVENTS_BODY,
                },
            )
            .await
            {
                Ok(pair) => pair,
                Err(err) => {
                    account_err = Some(err);
                    continue;
                }
            };
            if !(200..300).contains(&status) {
                account_err = Some(format!(
                    "CalDAV REPORT returned HTTP {status} for '{}'",
                    remote_cal.display_name
                ));
                continue;
            }

            for ics_payload in extract_calendar_data_blocks(&xml) {
                if let Ok(import_res) = state.db.import_ics_events(&ImportIcsRequest {
                    calendar_id: local_cal.id.clone(),
                    ics_content: ics_payload,
                    linked_thread_id: None,
                }) {
                    let newly_imported = import_res
                        .imported
                        .len()
                        .saturating_sub(import_res.updated_count);
                    result.events_imported += newly_imported;
                    result.events_updated += import_res.updated_count;
                }
            }
            result.calendars_synced += 1;
        }

        result.accounts_synced += 1;
        let synced_at = Utc::now().to_rfc3339();
        if let Some(ref e) = account_err {
            result.errors.push(format!("{}: {e}", acc.display_name));
        }
        updated_status.push((acc.id.clone(), Some(synced_at), account_err));
    }

    // Persist last_synced_at & last_error back to config.toml
    if !updated_status.is_empty() {
        let mut latest_cfg = state.read_config()?;
        for (id, synced_at, last_err) in updated_status {
            if let Some(acc) = latest_cfg
                .calendar
                .caldav_accounts
                .iter_mut()
                .find(|a| a.id == id)
            {
                acc.last_synced_at = synced_at;
                acc.last_error = last_err;
            }
        }
        if let Ok(saved) = state.update_config(latest_cfg) {
            sink.emit_config_updated(ConfigUpdatedEvent { config: saved });
        }
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::NoopEventSink;
    use hearth_core::{Database, InMemorySecretStore};
    use std::sync::Arc;
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn make_test_state() -> (AppState, TempDir) {
        let dir = TempDir::new().unwrap();
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::new(db, secrets, dir.path().join("config.toml")).unwrap();
        (state, dir)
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

    async fn spawn_mock_caldav_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}/dav/");

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let req = read_full_http_request(&mut socket).await.unwrap_or_default();
                    let first_line = req.lines().next().unwrap_or("");
                    let parts: Vec<&str> = first_line.split_whitespace().collect();
                    let method = parts.first().copied().unwrap_or("GET");
                    let path = parts.get(1).copied().unwrap_or("/");

                    // Require Basic auth matching alice@example.com:app-pass-1234
                    let expected_auth = format!(
                        "authorization: {}",
                        basic_auth_header("alice@example.com", "app-pass-1234").to_ascii_lowercase()
                    );
                    let has_auth = req
                        .lines()
                        .any(|l| l.trim().to_ascii_lowercase() == expected_auth);

                    let (status, body) = if !has_auth {
                        ("401 Unauthorized", "Unauthorized".to_string())
                    } else if method == "PROPFIND" && path == "/dav/" {
                        (
                            "207 Multi-Status",
                            r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat>
      <d:prop>
        <d:current-user-principal><d:href>/dav/principals/alice/</d:href></d:current-user-principal>
      </d:prop>
    </d:propstat>
  </d:response>
</d:multistatus>"#
                                .to_string(),
                        )
                    } else if method == "PROPFIND" && path == "/dav/principals/alice/" {
                        (
                            "207 Multi-Status",
                            r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/principals/alice/</d:href>
    <d:propstat>
      <d:prop>
        <c:calendar-home-set><d:href>/dav/calendars/alice/</d:href></c:calendar-home-set>
      </d:prop>
    </d:propstat>
  </d:response>
</d:multistatus>"#
                                .to_string(),
                        )
                    } else if method == "PROPFIND" && path == "/dav/calendars/alice/" {
                        (
                            "207 Multi-Status",
                            r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
  <d:response>
    <d:href>/dav/calendars/alice/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <d:displayname>Team Roadmap</d:displayname>
        <cs:getctag>ctag-1</cs:getctag>
      </d:prop>
    </d:propstat>
  </d:response>
</d:multistatus>"#
                                .to_string(),
                        )
                    } else if method == "REPORT" && path == "/dav/calendars/alice/work/" {
                        (
                            "207 Multi-Status",
                            r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alice/work/ev-1.ics</d:href>
    <d:propstat>
      <d:prop>
        <c:calendar-data>BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:caldav-sync-ev-1@example.com
DTSTART:20261218T160000Z
DTEND:20261218T170000Z
SUMMARY:CalDAV Product Sync
LOCATION:Room 4B
DESCRIPTION:Synced directly via CalDAV.\nhttps://meet.google.com/cal-davx-abc
END:VEVENT
END:VCALENDAR</c:calendar-data>
      </d:prop>
    </d:propstat>
  </d:response>
</d:multistatus>"#
                                .to_string(),
                        )
                    } else {
                        ("404 Not Found", "Not Found".to_string())
                    };

                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        (base_url, handle)
    }

    #[tokio::test]
    async fn caldav_discover_connect_sync_logs_network_and_keeps_password_out_of_config() {
        let (base_url, server_handle) = spawn_mock_caldav_server().await;
        let (state, _dir) = make_test_state();
        let sink = NoopEventSink;

        // 1. Test connection discovers Team Roadmap calendar
        let test_res = test_caldav_connection_with_state(
            &state,
            &sink,
            TestCalDavRequest {
                preset: CalDavPreset::Custom,
                server_url: base_url.clone(),
                username: "alice@example.com".to_string(),
                password: "app-pass-1234".to_string(),
            },
        )
        .await
        .expect("CalDAV test connection should succeed");
        assert!(test_res.ok);
        assert_eq!(test_res.calendars_found.len(), 1);
        assert_eq!(test_res.calendars_found[0].display_name, "Team Roadmap");

        // 2. Connect account stores password ONLY in SecretStore and syncs events
        let summary = connect_caldav_account_with_state(
            &state,
            &sink,
            ConnectCalDavRequest {
                preset: CalDavPreset::Custom,
                display_name: "Work CalDAV".to_string(),
                server_url: base_url.clone(),
                username: "alice@example.com".to_string(),
                password: "app-pass-1234".to_string(),
            },
        )
        .await
        .expect("connect CalDAV should succeed");
        assert!(summary.has_password);
        assert!(summary.last_synced_at.is_some());

        // Verify password never appears in serialized config.toml
        let cfg = state.read_config().unwrap();
        let toml_text = hearth_core::serialize_config(&cfg).unwrap();
        assert!(!toml_text.contains("app-pass-1234"));
        assert!(toml_text.contains("hearth.caldav."));

        // Verify calendar & event were synced into SQLCipher
        let calendars = state.db.list_calendars().unwrap();
        let synced_cal = calendars
            .iter()
            .find(|c| c.name == "Team Roadmap" && c.provider == CalendarProviderKind::Caldav)
            .expect("Team Roadmap calendar should be stored locally");
        let events = state
            .db
            .list_calendar_events(&hearth_core::ListCalendarEventsRequest {
                calendar_ids: Some(vec![synced_cal.id.clone()]),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "CalDAV Product Sync");
        assert_eq!(
            events[0].video_url.as_deref(),
            Some("https://meet.google.com/cal-davx-abc")
        );

        // 3. Re-sync is idempotent (updates rather than duplicating)
        let resync = sync_caldav_calendars_with_state(&state, &sink, Some(summary.id.clone()))
            .await
            .unwrap();
        assert_eq!(resync.calendars_synced, 1);
        assert_eq!(resync.events_updated, 1);
        assert_eq!(resync.events_imported, 0);

        // 4. Every outbound CalDAV request was logged to network_log with calendar_sync
        let logs = state.db.list_network_log(50).unwrap();
        assert!(!logs.is_empty());
        assert!(logs
            .iter()
            .all(|l| l.purpose == NetworkLogPurpose::CalendarSync));
        assert!(logs.iter().all(|l| l.provider_id == "caldav:custom"));

        // 5. Removing account clears SecretStore and deletes synced local calendars when asked
        remove_caldav_account_with_state(&state, &sink, summary.id.clone(), true).unwrap();
        assert!(list_caldav_accounts_with_state(&state).unwrap().is_empty());
        let after_cals = state.db.list_calendars().unwrap();
        assert!(after_cals
            .iter()
            .all(|c| c.provider != CalendarProviderKind::Caldav));

        server_handle.abort();
    }

    #[tokio::test]
    async fn local_only_mode_blocks_all_caldav_network_requests() {
        let (state, _dir) = make_test_state();
        let sink = NoopEventSink;
        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        state.update_config(cfg).unwrap();

        let err = test_caldav_connection_with_state(
            &state,
            &sink,
            TestCalDavRequest {
                preset: CalDavPreset::ICloud,
                server_url: "https://caldav.icloud.com/".to_string(),
                username: "alice@example.com".to_string(),
                password: "app-pass-1234".to_string(),
            },
        )
        .await
        .expect_err("local_only_mode must block remote CalDAV calls");
        assert!(err.contains("Local-only mode"));
        assert!(state.db.list_network_log(10).unwrap().is_empty());
    }

    #[test]
    fn rejects_spoofed_caldav_keychain_item_and_unsafe_followup_urls() {
        let mut cfg = hearth_core::AppConfig::default();
        cfg.calendar.caldav_accounts.push(CalDavAccountConfig {
            id: "caldav-test".to_string(),
            preset: CalDavPreset::Custom,
            display_name: "Custom".to_string(),
            server_url: "https://caldav.example.com/dav/".to_string(),
            username: "alice@example.com".to_string(),
            keychain_item: "hearth.db.encryption_key".to_string(),
            enabled: true,
            last_synced_at: None,
            last_error: None,
        });
        let err = hearth_core::validate_config(&cfg)
            .expect_err("must reject arbitrary keychain_item pointing to internal keys");
        assert!(err.to_string().contains("hearth.caldav.caldav-test.password"));

        let base = Url::parse("https://caldav.example.com/dav/").unwrap();
        let with_creds = Url::parse("https://user:pass@caldav.example.com/dav/").unwrap();
        assert!(!is_allowed_caldav_followup_url(
            &base,
            &with_creds,
            CalDavPreset::Custom
        ));
        let spoofed_icloud = Url::parse("https://p42-caldav.icloud.com/dav/").unwrap();
        assert!(!is_allowed_caldav_followup_url(
            &base,
            &spoofed_icloud,
            CalDavPreset::ICloud
        ));
        let icloud_base = Url::parse("https://caldav.icloud.com/").unwrap();
        assert!(is_allowed_caldav_followup_url(
            &icloud_base,
            &spoofed_icloud,
            CalDavPreset::ICloud
        ));
        let icloud_bad_port = Url::parse("https://p42-caldav.icloud.com:8443/dav/").unwrap();
        assert!(!is_allowed_caldav_followup_url(
            &icloud_base,
            &icloud_bad_port,
            CalDavPreset::ICloud
        ));
        assert_eq!(
            decode_xml_entities("<![CDATA[A &amp; B <tag>]]>"),
            "A &amp; B <tag>"
        );
    }
}
