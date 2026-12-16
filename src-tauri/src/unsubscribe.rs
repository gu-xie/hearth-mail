//! One-click unsubscribe execution (RFC 8058 HTTPS POST, HTTPS link, or review-only mailto).
//!
//! Security & privacy invariants:
//! - Requires explicit `user_confirmed: true` from a UI confirmation action.
//! - Never accepts an arbitrary URL from the frontend; always reads `headers_json` from the
//!   local SQLite `messages` table for `thread_id`.
//! - Respects `privacy.local_only_mode` for any outbound network action.
//! - Uses `reqwest::redirect::Policy::none()` so an attacker cannot redirect a POST to a
//!   loopback, LAN, or metadata IP.
//! - Logs every outbound HTTP POST to `network_log` (`purpose = external_approved`,
//!   `user_approved = true`) and emits `hearth://network-logged`.
//! - Never sends `mailto:` unsubscribe messages automatically (Manual Send Only).

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use hearth_core::{
    parse_unsubscribe_headers, NetworkLogEntry, NetworkLogPurpose, UnsubscribeInfo,
    UnsubscribeKind, UnsubscribeMailto,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use url::Url;
use uuid::Uuid;

use crate::commands::{HearthEventSink, TauriEventSink};
use crate::state::AppState;

const ONE_CLICK_BODY: &str = "List-Unsubscribe=One-Click";
const ONE_CLICK_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnsubscribeOutcomeStatus {
    Unsubscribed,
    OpenedBrowser,
    ComposeMailto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnsubscribeResult {
    pub status: UnsubscribeOutcomeStatus,
    pub kind: UnsubscribeKind,
    pub host: Option<String>,
    pub mailto: Option<UnsubscribeMailto>,
    pub http_status: Option<u16>,
}

/// Scans stored messages in `thread_id` (newest first) for a valid `List-Unsubscribe` header.
pub fn resolve_thread_unsubscribe_info(
    state: &AppState,
    thread_id: &str,
) -> Result<Option<UnsubscribeInfo>, String> {
    state
        .db
        .with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT headers_json
                 FROM messages
                 WHERE thread_id = ?1
                   AND headers_json IS NOT NULL
                 ORDER BY sent_at DESC",
            )?;
            let rows = stmt.query_map(params![thread_id], |row| row.get::<_, String>(0))?;
            for row in rows {
                let raw = row?;
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(info) = parse_unsubscribe_headers(&val) {
                        return Ok(Some(info));
                    }
                }
            }
            Ok(None)
        })
        .map_err(|e| e.to_string())
}

pub async fn unsubscribe_thread_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    thread_id: String,
    user_confirmed: bool,
) -> Result<UnsubscribeResult, String> {
    if !user_confirmed {
        return Err("Unsubscribe requires explicit user confirmation".to_string());
    }
    let info = resolve_thread_unsubscribe_info(state, &thread_id)?
        .ok_or_else(|| "This thread does not include a supported List-Unsubscribe header".to_string())?;

    let local_only = state
        .config
        .read()
        .map(|cfg| cfg.privacy.local_only_mode)
        .unwrap_or(false);

    match info.kind {
        UnsubscribeKind::OneClickHttps => {
            let target_url = info
                .https_url
                .as_deref()
                .ok_or_else(|| "Missing HTTPS unsubscribe URL".to_string())?;
            if local_only {
                return Err(
                    "Local-only mode is enabled. Turn it off in Settings -> Privacy to send an unsubscribe request."
                        .to_string(),
                );
            }
            if state.demo_mode {
                return Ok(UnsubscribeResult {
                    status: UnsubscribeOutcomeStatus::Unsubscribed,
                    kind: UnsubscribeKind::OneClickHttps,
                    host: info.host,
                    mailto: info.mailto,
                    http_status: Some(200),
                });
            }
            execute_one_click_post(state, sink, target_url, info.host, info.mailto).await
        }
        UnsubscribeKind::HttpsLink => {
            let target_url = info
                .https_url
                .as_deref()
                .ok_or_else(|| "Missing HTTPS unsubscribe URL".to_string())?;
            if local_only {
                return Err(
                    "Local-only mode is enabled. Turn it off in Settings -> Privacy to open an external unsubscribe page."
                        .to_string(),
                );
            }
            if !state.demo_mode {
                crate::onboarding::open_in_browser(target_url)?;
            }
            Ok(UnsubscribeResult {
                status: UnsubscribeOutcomeStatus::OpenedBrowser,
                kind: UnsubscribeKind::HttpsLink,
                host: info.host,
                mailto: info.mailto,
                http_status: None,
            })
        }
        UnsubscribeKind::Mailto => Ok(UnsubscribeResult {
            status: UnsubscribeOutcomeStatus::ComposeMailto,
            kind: UnsubscribeKind::Mailto,
            host: info.host,
            mailto: info.mailto,
            http_status: None,
        }),
    }
}

async fn execute_one_click_post(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    target_url: &str,
    host_fallback: Option<String>,
    mailto: Option<UnsubscribeMailto>,
) -> Result<UnsubscribeResult, String> {
    let parsed = Url::parse(target_url).map_err(|e| format!("Invalid unsubscribe URL: {e}"))?;
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .or(host_fallback)
        .unwrap_or_else(|| "unknown".to_string());
    let path = parsed.path().to_string();

    let client = reqwest::Client::builder()
        .timeout(ONE_CLICK_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Failed creating HTTP client: {e}"))?;

    let started = Instant::now();
    let response = client
        .post(target_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(ONE_CLICK_BODY)
        .send()
        .await;
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    match response {
        Ok(resp) => {
            let status_code = resp.status().as_u16();
            let bytes_received = resp
                .bytes()
                .await
                .map(|b| b.len() as u64)
                .unwrap_or(0);
            let ok = (200..400).contains(&status_code);
            let error = if ok {
                None
            } else {
                Some(format!("Unsubscribe endpoint returned HTTP {status_code}"))
            };
            let entry = NetworkLogEntry {
                id: Uuid::new_v4().to_string(),
                purpose: NetworkLogPurpose::ExternalApproved,
                provider_id: "unsubscribe".to_string(),
                method: "POST".to_string(),
                host: host.clone(),
                path,
                status_code: Some(status_code),
                bytes_sent: ONE_CLICK_BODY.len() as u64,
                bytes_received,
                duration_ms,
                user_approved: true,
                error: error.clone(),
                throttled: status_code == 429,
                retry_attempt: None,
                repair_count: None,
                created_at: Utc::now(),
            };
            let _ = state.db.insert_network_log(&entry);
            sink.emit_network_logged(crate::events::NetworkLoggedEvent { entry });

            if !ok {
                return Err(error.unwrap_or_else(|| "Unsubscribe request failed".to_string()));
            }
            Ok(UnsubscribeResult {
                status: UnsubscribeOutcomeStatus::Unsubscribed,
                kind: UnsubscribeKind::OneClickHttps,
                host: Some(host),
                mailto,
                http_status: Some(status_code),
            })
        }
        Err(err) => {
            let msg = format!("Unsubscribe request failed: {err}");
            let entry = NetworkLogEntry {
                id: Uuid::new_v4().to_string(),
                purpose: NetworkLogPurpose::ExternalApproved,
                provider_id: "unsubscribe".to_string(),
                method: "POST".to_string(),
                host,
                path,
                status_code: None,
                bytes_sent: ONE_CLICK_BODY.len() as u64,
                bytes_received: 0,
                duration_ms,
                user_approved: true,
                error: Some(msg.clone()),
                throttled: false,
                retry_attempt: None,
                repair_count: None,
                created_at: Utc::now(),
            };
            let _ = state.db.insert_network_log(&entry);
            sink.emit_network_logged(crate::events::NetworkLoggedEvent { entry });
            Err(msg)
        }
    }
}

#[tauri::command]
pub async fn unsubscribe_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    user_confirmed: bool,
) -> Result<UnsubscribeResult, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    unsubscribe_thread_with_sink(&state, sink, thread_id, user_confirmed).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::NoopEventSink;
    use hearth_core::Database;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn test_state() -> AppState {
        AppState::new(
            Database::open_in_memory().unwrap(),
            Arc::new(hearth_core::InMemorySecretStore::new()),
            std::env::temp_dir().join(format!("hearth-unsub-test-{}.toml", Uuid::new_v4())),
        )
        .unwrap()
    }

    fn seed_thread_with_headers(db: &Database, thread_id: &str, headers: &Value) {
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT OR IGNORE INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'owner@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, last_message_at, created_at, updated_at)
                 VALUES (?1, 'acc-1', ?1, 'Newsletter', ?2, ?2, ?2)",
                params![thread_id, now],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, headers_json, sent_at, created_at)
                 VALUES (?1, ?2, 'acc-1', ?1, '{\"email\":\"news@example.com\"}', 'Newsletter', ?3, ?4, ?4)",
                params![format!("msg-{thread_id}"), thread_id, serde_json::to_string(headers).unwrap(), now],
            )?;
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn requires_explicit_confirmation_and_respects_local_only_mode() {
        let state = test_state();
        let sink: Arc<dyn HearthEventSink> = Arc::new(NoopEventSink);
        seed_thread_with_headers(
            &state.db,
            "t-oneclick",
            &serde_json::json!({
                "List-Unsubscribe": "<https://unsub.example.com/optout>",
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
            }),
        );

        let err = unsubscribe_thread_with_sink(&state, Arc::clone(&sink), "t-oneclick".into(), false)
            .await
            .unwrap_err();
        assert!(err.contains("confirmation"));

        state.config.write().unwrap().privacy.local_only_mode = true;
        let err = unsubscribe_thread_with_sink(&state, Arc::clone(&sink), "t-oneclick".into(), true)
            .await
            .unwrap_err();
        assert!(err.contains("Local-only mode"));
    }

    #[tokio::test]
    async fn mailto_unsubscribe_returns_compose_payload_even_in_local_only_mode() {
        let state = test_state();
        state.config.write().unwrap().privacy.local_only_mode = true;
        let sink: Arc<dyn HearthEventSink> = Arc::new(NoopEventSink);
        seed_thread_with_headers(
            &state.db,
            "t-mailto",
            &serde_json::json!({
                "List-Unsubscribe": "<mailto:leave@lists.example.com?subject=Unsubscribe>"
            }),
        );

        let res = unsubscribe_thread_with_sink(&state, sink, "t-mailto".into(), true)
            .await
            .unwrap();
        assert_eq!(res.status, UnsubscribeOutcomeStatus::ComposeMailto);
        assert_eq!(res.kind, UnsubscribeKind::Mailto);
        assert_eq!(
            res.mailto.as_ref().map(|m| m.to.as_str()),
            Some("leave@lists.example.com")
        );
    }

    #[tokio::test]
    async fn one_click_post_sends_rfc8058_body_and_writes_network_log() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK";
            stream.write_all(resp.as_bytes()).unwrap();
            req
        });

        let state = test_state();
        let sink: Arc<dyn HearthEventSink> = Arc::new(NoopEventSink);
        let url = format!("http://{addr}/oneclick");
        let res = execute_one_click_post(&state, sink, &url, None, None)
            .await
            .unwrap();
        let raw_req = server.join().unwrap();

        assert!(raw_req.starts_with("POST /oneclick HTTP/1.1"));
        assert!(raw_req.ends_with(ONE_CLICK_BODY));
        assert_eq!(res.status, UnsubscribeOutcomeStatus::Unsubscribed);
        assert_eq!(res.http_status, Some(200));

        let logs = state.db.list_network_log(10).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].purpose, NetworkLogPurpose::ExternalApproved);
        assert_eq!(logs[0].provider_id, "unsubscribe");
        assert_eq!(logs[0].method, "POST");
        assert!(logs[0].user_approved);
    }
}
