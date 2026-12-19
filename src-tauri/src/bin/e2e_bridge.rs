//! Closed-loop E2E bridge for real-browser Playwright testing against the unmodified
//! production Vite `dist/` bundle and real Rust SQLCipher + `OpEngine` + FTS5 backend.
//!
//! Serves static files from `--dist <path>` (default `./dist`) alongside:
//! - `POST /__hearth_ipc` -> executes real Hearth Tauri IPC commands over SQLCipher + `OpEngine`
//! - `GET  /__hearth_state` -> exposes ground-truth SQLCipher DB state for E2E assertions
//!
//! Zero external network calls; uses synthetic `@example.com` fixtures only.

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use chrono::{Duration, Utc};
use hearth_core::db::ThreadQuery;
use hearth_core::{
    open_or_migrate_encrypted_db, AppConfig, Database, InMemoryDbKeyStore, OpKind,
};
use hearth_mail_lib::events::StorageStatus;
use hearth_mail_lib::storage;
use hearth_ops::{EnqueueOpRequest, OpEngine};
use rusqlite::params;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

struct BridgeState {
    db: Database,
    ops: OpEngine,
    config: RwLock<AppConfig>,
    dist_dir: PathBuf,
}

fn seed_e2e_database(db: &Database) {
    let base = Utc::now();
    let base_s = base.to_rfc3339();
    db.with_connection(|c| {
        let tx = c.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO accounts (id, provider, email, display_name, last_sync_at, created_at, updated_at)
             VALUES ('acc-e2e', 'gmail', 'alex@example.com', 'Alex Morgan', ?1, ?1, ?1)",
            params![base_s],
        )?;

        // Thread 1 (newest): Rich light-background HTML email with XSS vectors & remote tracker
        let t1_ts = base.to_rfc3339();
        let xss_and_dark_html = r##"<!doctype html><html><head><style>body{background:#ffffff;color:#111111;font-family:sans-serif;}</style></head><body bgcolor="#ffffff" style="background-color:#ffffff;color:#111111;padding:16px;"><h1>Quarterly Design Review</h1><p>Welcome to the Q4 synthesis report from <strong>ops@example.com</strong>. Every paragraph below verifies real iframe sizing and dark-email OKLCH contrast remapping.</p><p>Paragraph 2: Local-first privacy means zero remote pixels load while blocked.</p><p>Paragraph 3: Keyboard triage should feel instantaneous even on 200+ threads.</p><p>Paragraph 4: Sanitizer strips scripts, event handlers, and raw href navigation cleanly.</p><script>window.__hearthXssExecuted = true;</script><img id="tracker-img" src="https://tracker.example.com/pixel.gif" width="1" height="1" /><a id="evil-link" href="javascript:alert(1)" onclick="window.__hearthXssExecuted=true">Click here</a></body></html>"##;
        tx.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, is_trashed,
                last_message_at, message_count, created_at, updated_at
             ) VALUES (
                'thr-e2e-xss-dark', 'acc-e2e', 'pt-e2e-1',
                'Quarterly Design Review',
                'Welcome to the Q4 synthesis report from ops@example.com.',
                '[{\"name\":\"Ops Team\",\"email\":\"ops@example.com\"}]',
                'cat-primary', 1, 0, 0, 0, ?1, 1, ?1, ?1
             )",
            params![t1_ts],
        )?;
        tx.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, to_json,
                subject, snippet, body_text, body_html, search_text,
                sent_at, is_unread, is_draft, has_attachments, created_at
             ) VALUES (
                'msg-e2e-1', 'thr-e2e-xss-dark', 'acc-e2e', 'pm-e2e-1',
                '{\"name\":\"Ops Team\",\"email\":\"ops@example.com\"}',
                '[{\"name\":\"Alex Morgan\",\"email\":\"alex@example.com\"}]',
                'Quarterly Design Review',
                'Welcome to the Q4 synthesis report from ops@example.com.',
                'Welcome to the Q4 synthesis report.',
                ?2,
                'Welcome to the Q4 synthesis report from ops@example.com.',
                ?1, 1, 0, 0, ?1
             )",
            params![t1_ts, xss_and_dark_html],
        )?;

        // Thread 2: FTS5 unique search needle
        let t2_ts = (base - Duration::minutes(5)).to_rfc3339();
        tx.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, participants_json,
                category_id, is_unread, is_starred, is_archived, is_trashed,
                last_message_at, message_count, created_at, updated_at
             ) VALUES (
                'thr-e2e-fts', 'acc-e2e', 'pt-e2e-2',
                'Zirconium Quarterly Budget',
                'Approved figures for the zirconium laboratory expansion.',
                '[{\"name\":\"Finance\",\"email\":\"finance@example.com\"}]',
                'cat-primary', 1, 1, 0, 0, ?1, 1, ?1, ?1
             )",
            params![t2_ts],
        )?;
        tx.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, to_json,
                subject, snippet, body_text, body_html, search_text,
                sent_at, is_unread, is_draft, has_attachments, created_at
             ) VALUES (
                'msg-e2e-2', 'thr-e2e-fts', 'acc-e2e', 'pm-e2e-2',
                '{\"name\":\"Finance\",\"email\":\"finance@example.com\"}',
                '[{\"name\":\"Alex Morgan\",\"email\":\"alex@example.com\"}]',
                'Zirconium Quarterly Budget',
                'Approved figures for the zirconium laboratory expansion.',
                'Approved figures for the zirconium laboratory expansion.',
                '<p>Approved figures for the <strong>zirconium</strong> laboratory expansion.</p>',
                'Approved figures for the zirconium laboratory expansion.',
                ?1, 1, 0, 0, ?1
             )",
            params![t2_ts],
        )?;

        // 200 synthetic threads for real-browser virtualized scrolling
        for i in 0..200i64 {
            let ts = (base - Duration::minutes(10 + i)).to_rfc3339();
            let tid = format!("thr-e2e-scroll-{i:03}");
            let ptid = format!("pt-e2e-scroll-{i:03}");
            let mid = format!("msg-e2e-scroll-{i:03}");
            let pmid = format!("pm-e2e-scroll-{i:03}");
            let subj = format!("Engineering Update #{i:03}");
            let snip = format!("Synthetic status update number {i} for scroll testing.");
            let from_email = format!("sender{i}@example.com");
            let from_json = format!("{{\"name\":\"Sender {i}\",\"email\":\"{from_email}\"}}");
            let parts_json = format!("[{from_json}]");
            let cat = if i % 4 == 0 {
                "cat-primary"
            } else if i % 4 == 1 {
                "cat-updates"
            } else if i % 4 == 2 {
                "cat-promotions"
            } else {
                "cat-social"
            };
            tx.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (?1, 'acc-e2e', ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, ?8, 1, ?8, ?8)",
                params![tid, ptid, subj, snip, parts_json, cat, if i % 3 == 0 { 1 } else { 0 }, ts],
            )?;
            tx.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, to_json,
                    subject, snippet, body_text, search_text,
                    sent_at, is_unread, is_draft, has_attachments, created_at
                 ) VALUES (?1, ?2, 'acc-e2e', ?3, ?4, '[]', ?5, ?6, ?6, ?6, ?7, ?8, 0, 0, ?7)",
                params![mid, tid, pmid, from_json, subj, snip, ts, if i % 3 == 0 { 1 } else { 0 }],
            )?;
        }

        tx.commit()?;
        Ok(())
    })
    .expect("seed e2e db");
}

fn dispatch_ipc(state: &BridgeState, cmd: &str, args: &Value) -> std::result::Result<Value, String> {
    match cmd {
        "get_storage_status" => Ok(serde_json::to_value(StorageStatus::ready(true)).unwrap()),
        "get_config" => {
            let cfg = state.config.read().unwrap().clone();
            Ok(serde_json::to_value(cfg).unwrap())
        }
        "save_config" => {
            if let Some(cfg_val) = args.get("config") {
                let parsed: AppConfig =
                    serde_json::from_value(cfg_val.clone()).map_err(|e| e.to_string())?;
                *state.config.write().unwrap() = parsed.clone();
                Ok(serde_json::to_value(parsed).unwrap())
            } else {
                Ok(serde_json::to_value(state.config.read().unwrap().clone()).unwrap())
            }
        }
        "list_accounts" => {
            let accts = state.db.list_accounts().map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(accts).unwrap())
        }
        "list_categories" => {
            let cats = state.db.list_categories().map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(cats).unwrap())
        }
        "list_threads" => {
            let req = args
                .get("query")
                .or_else(|| args.get("request"))
                .unwrap_or(args);
            let account_id = req.get("account_id").and_then(Value::as_str);
            let space_id = req.get("space_id").and_then(Value::as_str);
            let category_id = req.get("category_id").and_then(Value::as_str);
            let sub_category_id = req.get("sub_category_id").and_then(Value::as_str);
            let needs_reply = req.get("needs_reply").and_then(Value::as_bool);
            let folder = req.get("folder").and_then(Value::as_str);
            let text = req.get("text").and_then(Value::as_str);
            let sender = req.get("sender").and_then(Value::as_str);
            let recipient = req.get("recipient").and_then(Value::as_str);
            let subject = req.get("subject").and_then(Value::as_str);
            let is_unread = req.get("is_unread").and_then(Value::as_bool);
            let is_starred = req.get("is_starred").and_then(Value::as_bool);
            let after = req.get("after").and_then(Value::as_str);
            let before_date = req.get("before_date").and_then(Value::as_str);
            let has_attachments = req
                .get("has_attachments")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = req
                .get("limit")
                .and_then(Value::as_u64)
                .map(|v| v as u32)
                .unwrap_or(100);
            let before_ts = req.get("before_last_message_at").and_then(Value::as_str);
            let before_id = req.get("before_thread_id").and_then(Value::as_str);
            let before = match (before_ts, before_id) {
                (Some(ts), Some(id)) => Some((ts, id)),
                _ => None,
            };
            let rows = state
                .db
                .query_threads(ThreadQuery {
                    account_id,
                    space_id,
                    category_id,
                    sub_category_id,
                    needs_reply,
                    smart_rule_id: req.get("smart_rule_id").and_then(Value::as_str),
                    min_urgency: req.get("min_urgency").and_then(Value::as_f64),
                    folder,
                    text,
                    sender,
                    recipient,
                    subject,
                    is_unread,
                    is_starred,
                    after,
                    before_date,
                    has_attachments,
                    limit,
                    before,
                })
                .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(rows).unwrap())
        }
        "get_thread" => {
            let thread_id = args
                .get("threadId")
                .or_else(|| args.get("thread_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| "missing threadId".to_string())?;
            let fetched =
                storage::get_fetched_thread(&state.db, thread_id).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(fetched).unwrap())
        }
        "enqueue_op" => {
            let req = args
                .get("req")
                .or_else(|| args.get("request"))
                .unwrap_or(args);
            let account_id = req
                .get("account_id")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing account_id".to_string())?
                .to_string();
            let thread_id = req
                .get("thread_id")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing thread_id".to_string())?
                .to_string();
            let kind: OpKind = serde_json::from_value(
                req.get("kind")
                    .cloned()
                    .ok_or_else(|| "missing kind".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let payload_json = req.get("payload_json").cloned().filter(|v| !v.is_null());
            let (op, _, _) = state
                .ops
                .enqueue_op(EnqueueOpRequest {
                    account_id,
                    thread_id,
                    message_id: None,
                    kind,
                    payload_json,
                })
                .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(op).unwrap())
        }
        "undo_op" => {
            let op_id = args
                .get("opId")
                .or_else(|| args.get("op_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| "missing opId".to_string())?;
            let (op, _, _) = state.ops.undo_op(op_id).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(op).unwrap())
        }
        "list_unresolved_ops" => {
            let ops = state
                .ops
                .list_unresolved_ops(None)
                .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(ops).unwrap())
        }
        "list_spaces" => {
            let spaces = state.db.list_spaces().map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(spaces).unwrap())
        }
        "get_active_space" => Ok(Value::Null),
        "list_network_log" => {
            let logs = state.db.list_network_log(200).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(logs).unwrap())
        }
        "list_account_tab_sources" => {
            let map = state
                .db
                .list_account_tab_sources()
                .map_err(|e| e.to_string())?;
            let out: Vec<Value> = map
                .into_iter()
                .map(|(account_id, tab_source)| {
                    json!({ "account_id": account_id, "tab_source": tab_source })
                })
                .collect();
            Ok(Value::Array(out))
        }
        "list_sender_rules"
        | "list_sender_bundle_prefs"
        | "list_outbox"
        | "list_scheduled_sends"
        | "list_calendars"
        | "list_calendar_events"
        | "list_pending_send_intents"
        | "list_message_attachments"
        | "take_pending_mailto_links" => Ok(json!([])),
        "resolve_message_inline_images" => Ok(json!({})),
        "take_pending_scheduled_notification"
        | "get_update_status"
        | "check_for_update" => Ok(Value::Null),
        "get_draft_sync_state" => Ok(json!({ "disclosure_shown": true, "accounts": [] })),
        "get_gmail_oauth_client_status" => Ok(json!({
            "hearth_oauth_available": true,
            "using_custom_client": false,
            "custom_client_id": null
        })),
        "get_connections_health" => Ok(json!({
            "gmail_client": { "hearth_oauth_available": true, "using_custom_client": false },
            "accounts": []
        })),
        "get_background_send_helper_status" => Ok(json!({
            "supported": true,
            "enabled": false,
            "installed": false,
            "needs_os_permission": false
        })),
        "get_install_location_status" => Ok(json!({
            "in_applications": true,
            "should_offer_move": false
        })),
        "get_whats_new_state" => Ok(json!({
            "current_version": "0.16.10",
            "last_seen_version": "0.16.10",
            "should_show": false
        })),
        "list_contact_sources_status" => Ok(json!({
            "local_index_count": 0,
            "mac_contacts_status": "not_determined",
            "google_contacts_accounts": []
        })),
        _ => Ok(Value::Null),
    }
}

fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "png" => "image/png",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

async fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

async fn handle_client(mut stream: TcpStream, state: Arc<BridgeState>) {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = pos + 4;
                    break;
                }
                if buf.len() > 1024 * 1024 {
                    return;
                }
            }
        }
    }

    let (method, path_only, content_length) = {
        let head_str = String::from_utf8_lossy(&buf[..header_end]);
        let mut lines = head_str.lines();
        let request_line = lines.next().unwrap_or("");
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("GET").to_string();
        let raw_path = parts.next().unwrap_or("/");
        let path_only = raw_path.split('?').next().unwrap_or("/").to_string();
        let mut content_length: usize = 0;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
                }
            }
        }
        (method, path_only, content_length)
    };

    while buf.len() < header_end + content_length {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let body = &buf[header_end..std::cmp::min(buf.len(), header_end + content_length)];

    if method == "POST" && path_only == "/__hearth_ipc" {
        let req: Value = match serde_json::from_slice(body) {
            Ok(v) => v,
            Err(e) => {
                let err = serde_json::to_vec(&json!({ "error": format!("bad json: {e}") })).unwrap();
                write_response(&mut stream, "400 Bad Request", "application/json", &err).await;
                return;
            }
        };
        let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("");
        let args = req.get("args").cloned().unwrap_or(Value::Null);
        match dispatch_ipc(&state, cmd, &args) {
            Ok(val) => {
                let bytes = serde_json::to_vec(&json!({ "ok": val })).unwrap();
                write_response(&mut stream, "200 OK", "application/json", &bytes).await;
            }
            Err(err) => {
                let bytes = serde_json::to_vec(&json!({ "error": err })).unwrap();
                write_response(&mut stream, "200 OK", "application/json", &bytes).await;
            }
        }
        return;
    }

    if method == "GET" && path_only == "/__hearth_state" {
        let thread_states: Vec<Value> = state
            .db
            .with_read_connection(|c| {
                let mut stmt = c.prepare_cached(
                    "SELECT id, is_archived, is_unread FROM threads WHERE id IN ('thr-e2e-xss-dark', 'thr-e2e-fts')",
                )?;
                let rows = stmt.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "is_archived": r.get::<_, i64>(1)? != 0,
                        "is_unread": r.get::<_, i64>(2)? != 0,
                    }))
                })?;
                Ok(rows.filter_map(std::result::Result::ok).collect())
            })
            .unwrap_or_default();
        let op_count: i64 = state
            .db
            .with_read_connection(|c| {
                Ok(c.query_row("SELECT COUNT(*) FROM op_queue", [], |r| r.get(0))?)
            })
            .unwrap_or(0);
        let bytes = serde_json::to_vec(&json!({
            "threads": thread_states,
            "op_queue_count": op_count,
        }))
        .unwrap();
        write_response(&mut stream, "200 OK", "application/json", &bytes).await;
        return;
    }

    // Static asset serving from built production `dist/`.
    let rel = path_only.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.contains("..") {
        write_response(&mut stream, "403 Forbidden", "text/plain", b"forbidden").await;
        return;
    }
    let file_path = state.dist_dir.join(rel);
    match tokio::fs::read(&file_path).await {
        Ok(bytes) => {
            write_response(&mut stream, "200 OK", content_type_for(&file_path), &bytes).await;
        }
        Err(_) => {
            write_response(&mut stream, "404 Not Found", "text/plain", b"not found").await;
        }
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut dist_dir = PathBuf::from("dist");
    for pair in args.windows(2) {
        if pair[0] == "--dist" {
            dist_dir = PathBuf::from(&pair[1]);
        }
    }

    let tmp_dir = std::env::temp_dir().join(format!("hearth-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).expect("create e2e temp dir");
    let db_path = tmp_dir.join("hearth.db");
    let key_store = InMemoryDbKeyStore::new();
    let opened = open_or_migrate_encrypted_db(&db_path, &key_store, None)
        .expect("open encrypted SQLCipher e2e db");
    seed_e2e_database(&opened.db);

    let mut cfg = AppConfig::default();
    cfg.layout.theme = hearth_core::ThemeMode::Dark;
    cfg.privacy.load_remote_images_by_default = false;

    let ops = OpEngine::new(opened.db.clone());
    let state = Arc::new(BridgeState {
        db: opened.db,
        ops,
        config: RwLock::new(cfg),
        dist_dir,
    });

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral e2e port");
    let addr = listener.local_addr().unwrap();
    println!("HEARTH_E2E_URL=http://{addr}");

    loop {
        if let Ok((stream, _)) = listener.accept().await {
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                handle_client(stream, st).await;
            });
        }
    }
}
