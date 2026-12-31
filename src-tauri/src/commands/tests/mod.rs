use super::*;
use chrono::Utc;
use hearth_core::{Account, EmailAddress, FetchedThread, MailProviderKind, Thread};
use hearth_ops::{
    OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::events::{
    AccountAuthChangedEvent, AccountSyncHealth, ConfigUpdatedEvent, ProviderHealthEvent,
    SyncProgressEvent,
};
use crate::state::AppState;
use crate::storage;

mod accounts_sync;
mod classify;
mod contacts_settings;
mod drafts_sending;
mod sweep;

/// Reads a complete HTTP/1.1 request (headers + full `Content-Length` body) so mock servers
/// never close the socket with unread request bytes in the kernel buffer (which causes Winsock
/// on Windows to send a TCP RST that races with `reqwest` reading the HTTP response).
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

async fn write_http_response_and_shutdown(stream: &mut tokio::net::TcpStream, resp: &[u8]) {
    let _ = stream.write_all(resp).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

fn sample_send_request(account_id: &str) -> SendMessageRequest {
    SendMessageRequest {
        account_id: account_id.to_string(),
        to: vec![EmailAddress {
            name: Some("Sam".to_string()),
            email: "sam@example.com".to_string(),
        }],
        cc: vec![],
        bcc: vec![],
        subject: "Safety check".to_string(),
        body_text: "Hello Sam".to_string(),
        body_html: None,
        in_reply_to_message_id: None,
        thread_id: None,
        user_confirmed_send: true,
        attachment_ids: vec![],
        gmail_draft_id: None,
    }
}

#[derive(Default)]
struct RecordingEventSink {
    sync_progress: std::sync::Mutex<Vec<SyncProgressEvent>>,
    sync_health_changed: std::sync::Mutex<Vec<AccountSyncHealth>>,
    thread_updated: std::sync::Mutex<Vec<OpsThreadUpdatedEvent>>,
    op_status: std::sync::Mutex<Vec<OpsStatusEvent>>,
    network_logged: std::sync::Mutex<Vec<NetworkLoggedEvent>>,
    provider_health: std::sync::Mutex<Vec<ProviderHealthEvent>>,
    account_auth_changed: std::sync::Mutex<Vec<AccountAuthChangedEvent>>,
}

impl OpEventSink for RecordingEventSink {
    fn on_thread_updated(&self, event: OpsThreadUpdatedEvent) {
        self.thread_updated.lock().unwrap().push(event);
    }
    fn on_op_status(&self, event: OpsStatusEvent) {
        self.op_status.lock().unwrap().push(event);
    }
}

impl HearthEventSink for RecordingEventSink {
    fn emit_sync_progress(&self, event: SyncProgressEvent) {
        self.sync_progress.lock().unwrap().push(event);
    }
    fn emit_sync_health_changed(&self, event: AccountSyncHealth) {
        self.sync_health_changed.lock().unwrap().push(event);
    }
    fn emit_network_logged(&self, event: NetworkLoggedEvent) {
        self.network_logged.lock().unwrap().push(event);
    }
    fn emit_provider_health(&self, event: ProviderHealthEvent) {
        self.provider_health.lock().unwrap().push(event);
    }
    fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
    fn emit_account_auth_changed(&self, event: AccountAuthChangedEvent) {
        self.account_auth_changed.lock().unwrap().push(event);
    }
}

fn seed_test_account_and_threads(state: &AppState) {
    let now = Utc::now();
    storage::upsert_account(
        &state.db,
        &Account {
            id: "acc-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "user@example.com".to_string(),
            display_name: Some("User".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();

    let make_thread = |id: &str,
                       category_id: Option<&str>,
                       is_archived: bool,
                       is_trashed: bool,
                       offset_secs: i64,
                       body_text: Option<&str>,
                       body_html: Option<&str>| {
        let ts = now + chrono::Duration::seconds(offset_secs);
        FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: format!("Subject {id}"),
                snippet: String::new(),
                participants: vec![],
                category_id: category_id.map(ToString::to_string),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: category_id == Some("cat-needs-reply"),
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived,
                is_trashed,
                snoozed_until: None,
                last_message_at: ts,
                message_count: 1,
                label_ids: vec![],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                decision_signals: None,
                created_at: ts,
                updated_at: ts,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: format!("Subject {id}"),
                snippet: String::new(),
                body_text: body_text.map(ToString::to_string),
                body_html: body_html.map(ToString::to_string),
                sent_at: ts,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec![],
                created_at: ts,
            }],
            labels: vec![],
        }
    };

    let long_utf8 = "🎉".repeat(1300);
    storage::upsert_fetched_threads(
        &state.db,
        &[
            make_thread(
                "thr-uncat-1",
                None,
                false,
                false,
                30,
                Some(&long_utf8),
                None,
            ),
            make_thread(
                "thr-uncat-html",
                None,
                false,
                false,
                20,
                None,
                Some("<p>Invoice <strong>#99</strong> total $42</p>"),
            ),
            make_thread(
                "thr-cat-1",
                Some("cat-needs-reply"),
                false,
                false,
                10,
                Some("Already needs reply"),
                None,
            ),
            make_thread(
                "thr-archived",
                None,
                true,
                false,
                5,
                Some("Archived thread"),
                None,
            ),
            make_thread(
                "thr-trashed",
                None,
                false,
                true,
                1,
                Some("Trashed thread"),
                None,
            ),
        ],
        &[],
    )
    .unwrap();
}

