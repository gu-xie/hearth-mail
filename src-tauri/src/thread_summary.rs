//! Local-first thread summarization command (`summarize_thread`) with session-scoped caching.
//!
//! Reads the thread's synced messages directly from encrypted SQLite, strips HTML/CSS via
//! `hearth_core::extract_visible_text_from_html`, and routes through `AppState::draft_router_for_inference()`
//! so all privacy guards (`local_only_mode`, `ask_before_cloud_fallback`, missing cloud key
//! blocking, and live `network_log` recording) are enforced identically to AI drafting.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use chrono::Utc;
use hearth_core::{extract_visible_text_from_html, EmailAddress};
use hearth_draft::{
    build_demo_summary, SummaryMessageInput, ThreadSummaryRequest, ThreadSummaryResponse,
};
use rusqlite::params;
use tauri::{AppHandle, State};

use crate::commands::{HearthEventSink, TauriEventSink};
use crate::events::NetworkLoggedEvent;
use crate::state::AppState;

const MAX_CACHE_ENTRIES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SummaryCacheKey {
    thread_id: String,
    message_count: usize,
    latest_sent_at: String,
    active_profile_id: String,
}

fn summary_cache() -> &'static Mutex<HashMap<SummaryCacheKey, ThreadSummaryResponse>> {
    static CACHE: OnceLock<Mutex<HashMap<SummaryCacheKey, ThreadSummaryResponse>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn load_summary_request_from_db(
    state: &AppState,
    thread_id: &str,
) -> Result<(ThreadSummaryRequest, String), String> {
    state
        .db
        .with_connection(|conn| {
            let (subject, account_id): (String, String) = conn
                .query_row(
                    "SELECT subject, account_id FROM threads WHERE id = ?1",
                    params![thread_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|e| hearth_core::HearthError::NotFound(format!("thread '{thread_id}' not found: {e}")))?;

            let self_address: Option<String> = conn
                .query_row(
                    "SELECT email FROM accounts WHERE id = ?1",
                    params![account_id],
                    |row| row.get(0),
                )
                .ok();

            let mut stmt = conn.prepare(
                "SELECT from_json, sent_at, body_text, body_html, snippet
                 FROM messages
                 WHERE thread_id = ?1
                 ORDER BY sent_at ASC",
            )?;
            let rows = stmt.query_map(params![thread_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?;

            let mut messages = Vec::new();
            let mut latest_sent_at = String::new();
            for row in rows {
                let (from_json, sent_at, body_text, body_html, snippet) = row?;
                latest_sent_at = sent_at.clone();
                let from = serde_json::from_str::<EmailAddress>(&from_json)
                    .map(|addr| match addr.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        Some(name) => format!("{name} <{}>", addr.email),
                        None => addr.email,
                    })
                    .unwrap_or_else(|_| from_json);

                let excerpt = if let Some(text) = body_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    text.to_string()
                } else if let Some(html) = body_html.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    extract_visible_text_from_html(html)
                } else {
                    snippet
                };

                messages.push(SummaryMessageInput {
                    from,
                    sent_at,
                    body_excerpt: excerpt,
                });
            }

            Ok((
                ThreadSummaryRequest {
                    thread_id: thread_id.to_string(),
                    subject,
                    messages,
                    self_address,
                },
                latest_sent_at,
            ))
        })
        .map_err(|e| e.to_string())
}

pub async fn summarize_thread_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    thread_id: String,
    force_refresh: bool,
) -> Result<ThreadSummaryResponse, String> {
    let (req, latest_sent_at) = load_summary_request_from_db(state, &thread_id)?;

    let active_profile_id = state
        .config
        .read()
        .map(|cfg| cfg.drafting.active.clone())
        .unwrap_or_else(|_| "off".to_string());

    let cache_key = SummaryCacheKey {
        thread_id: thread_id.clone(),
        message_count: req.messages.len(),
        latest_sent_at,
        active_profile_id: if state.demo_mode {
            "demo-local".to_string()
        } else {
            active_profile_id
        },
    };

    if !force_refresh {
        if let Ok(guard) = summary_cache().lock() {
            if let Some(cached) = guard.get(&cache_key) {
                let mut hit = cached.clone();
                hit.cached = true;
                return Ok(hit);
            }
        }
    }

    let response = if state.demo_mode {
        build_demo_summary(&req)
    } else {
        let router = state
            .draft_router_for_inference()
            .map_err(|e| e.to_string())?;
        let started_at = Utc::now();
        let res = router
            .summarize_thread(&req)
            .await
            .map_err(|e| e.to_string())?;
        if let Ok(entries) = state.db.list_network_log(20) {
            for entry in entries.into_iter().rev() {
                if entry.created_at >= started_at {
                    sink.emit_network_logged(NetworkLoggedEvent { entry });
                }
            }
        }
        res
    };

    if let Ok(mut guard) = summary_cache().lock() {
        if guard.len() >= MAX_CACHE_ENTRIES {
            guard.clear();
        }
        guard.insert(cache_key, response.clone());
    }

    Ok(response)
}

#[tauri::command]
pub async fn summarize_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    force_refresh: Option<bool>,
) -> Result<ThreadSummaryResponse, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    summarize_thread_with_sink(&state, &sink, thread_id, force_refresh.unwrap_or(false)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::NoopEventSink;
    use hearth_core::{Database, DraftProfile, DraftProfileKind, InMemorySecretStore};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use uuid::Uuid;

    fn seed_thread(db: &Database, thread_id: &str) {
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT OR IGNORE INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'owner@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, last_message_at, message_count, created_at, updated_at)
                 VALUES (?1, 'acc-1', ?1, 'Launch Readiness', 'Please confirm by Friday?', ?2, 1, ?2, ?2)",
                params![thread_id, now],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, snippet, body_text, sent_at, created_at)
                 VALUES (?1, ?2, 'acc-1', ?1, '{\"name\":\"Sam\",\"email\":\"sam@example.com\"}', 'Launch Readiness', 'Please confirm by Friday?', 'Hi! Are we still good to ship v1 on Friday afternoon?', ?3, ?3)",
                params![format!("msg-{thread_id}"), thread_id, now],
            )?;
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn demo_mode_summarizes_locally_and_caches_second_call() {
        let state = AppState::with_mode(
            Database::open_in_memory().unwrap(),
            Arc::new(InMemorySecretStore::new()),
            std::env::temp_dir().join(format!("hearth-summary-demo-{}.toml", Uuid::new_v4())),
            true,
        )
        .unwrap();
        let tid = format!("t-demo-{}", Uuid::new_v4());
        seed_thread(&state.db, &tid);
        let sink = NoopEventSink;

        let first = summarize_thread_with_sink(&state, &sink, tid.clone(), false)
            .await
            .unwrap();
        assert!(!first.cached);
        assert!(!first.leaves_device);
        assert!(!first.summary.is_empty());
        assert_eq!(first.quick_replies.len(), 3);

        let second = summarize_thread_with_sink(&state, &sink, tid, false)
            .await
            .unwrap();
        assert!(second.cached);
        assert_eq!(second.summary, first.summary);
    }

    #[tokio::test]
    async fn summarizes_via_local_openai_server_and_logs_network_request() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let content = serde_json::json!({
                "summary": "Sam asks whether v1 is still on track to ship Friday afternoon.",
                "key_points": ["Target ship window is Friday afternoon"],
                "action_items": ["Confirm Friday v1 ship readiness to Sam"],
                "quick_replies": [
                    { "label": "Confirm Friday", "body": "Yes, we are still on track for Friday afternoon!" }
                ]
            })
            .to_string();
            let body = serde_json::json!({
                "choices": [{ "message": { "content": content } }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let state = AppState::new(
            Database::open_in_memory().unwrap(),
            Arc::new(InMemorySecretStore::new()),
            std::env::temp_dir().join(format!("hearth-summary-local-{}.toml", Uuid::new_v4())),
        )
        .unwrap();
        {
            let mut cfg = state.config.write().unwrap();
            cfg.drafting.active = "local-test".to_string();
            cfg.drafting.profiles.insert(
                "local-test".to_string(),
                DraftProfile {
                    kind: DraftProfileKind::OpenaiCompatible,
                    base_url: Some(format!("http://{addr}/v1")),
                    model: Some("qwen-local".to_string()),
                    keychain_item: None,
                },
            );
        }
        let tid = format!("t-local-{}", Uuid::new_v4());
        seed_thread(&state.db, &tid);
        let sink = NoopEventSink;

        let res = summarize_thread_with_sink(&state, &sink, tid, true)
            .await
            .unwrap();
        server.join().unwrap();

        assert_eq!(res.provider_id, "local-test");
        assert_eq!(res.model, "qwen-local");
        assert!(!res.leaves_device);
        assert!(res.summary.contains("Friday afternoon"));
        assert_eq!(res.action_items.len(), 1);
        assert_eq!(res.quick_replies[0].label, "Confirm Friday");

        let logs = state.db.list_network_log(10).unwrap();
        assert!(!logs.is_empty());
        assert_eq!(logs[0].provider_id, "local-test");
    }
}
