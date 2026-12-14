//! Explicit provider handoff for attachments which are not stored locally.
use tauri::State;

use crate::{onboarding::open_in_browser, state::AppState, storage};
use hearth_core::MailProviderKind;

fn gmail_thread_url(email: &str, provider_thread_id: &str) -> Result<String, String> {
    // Gmail thread IDs are opaque, but never permit URL or fragment syntax here.
    if provider_thread_id.is_empty()
        || !provider_thread_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("This thread cannot be opened in Gmail.".into());
    }
    let mut url = url::Url::parse("https://mail.google.com/mail/").map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("authuser", email);
    url.set_fragment(Some(&format!("all/{provider_thread_id}")));
    Ok(url.into())
}

#[tauri::command]
pub async fn open_attachment_in_provider(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: String,
) -> Result<(), String> {
    if state.demo_mode {
        return Err("Attachments are unavailable in demo mode.".into());
    }
    let thread = storage::get_fetched_thread(&state.db, &thread_id).map_err(|e| e.to_string())?;
    if !thread.messages.iter().any(|m| m.id == message_id && m.has_attachments) {
        return Err("This message has no available attachment handoff.".into());
    }
    let account = storage::get_account(&state.db, &thread.thread.account_id).map_err(|e| e.to_string())?;
    if account.provider != MailProviderKind::Gmail {
        return Err("Opening attachments in this provider is not available yet.".into());
    }
    open_in_browser(&gmail_thread_url(&account.email, &thread.thread.provider_thread_id)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gmail_url_is_account_scoped_and_rejects_fragment_injection() {
        assert_eq!(gmail_thread_url("test+one@example.test", "abc_123").unwrap(),
            "https://mail.google.com/mail/?authuser=test%2Bone%40example.test#all/abc_123");
        for id in ["", "abc/../inbox", "abc#inbox", "abc?x=y"] {
            assert!(gmail_thread_url("test@example.test", id).is_err());
        }
    }
}

use std::{collections::HashMap, io::Write, sync::{Mutex, OnceLock}};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use hearth_mail_gmail::attachments::AttachmentInfo;

static DOWNLOADS: OnceLock<Mutex<HashMap<String, oneshot::Sender<()>>>> = OnceLock::new();
fn downloads() -> &'static Mutex<HashMap<String, oneshot::Sender<()>>> {
    DOWNLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn attachment_context(state: &AppState, thread_id: &str, message_id: &str) -> Result<(hearth_core::Account, String), String> {
    if state.demo_mode { return Err("Attachments are unavailable in demo mode.".into()); }
    let thread = storage::get_fetched_thread(&state.db, thread_id).map_err(|e| e.to_string())?;
    let message = thread.messages.iter().find(|m| m.id == message_id && m.has_attachments)
        .ok_or("This message has no available attachments.")?;
    let account = storage::get_account(&state.db, &thread.thread.account_id).map_err(|e| e.to_string())?;
    if message.account_id != account.id || account.provider != MailProviderKind::Gmail {
        return Err("Attachments are unavailable for this provider.".into());
    }
    Ok((account, message.provider_message_id.clone()))
}

#[tauri::command]
pub async fn list_message_attachments(state: State<'_, AppState>, thread_id: String, message_id: String) -> Result<Vec<AttachmentInfo>, String> {
    let (account, provider_id) = attachment_context(&state, &thread_id, &message_id)?;
    state.gmail_provider.list_attachments(&account, &provider_id).await.map_err(|e| e.to_string())
}

fn safe_filename(name: &str) -> String {
    let basename = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = basename.chars().filter(|c| !c.is_control() && *c != ':').take(200).collect();
    if cleaned.trim().is_empty() || cleaned == "." || cleaned == ".." { "attachment".into() } else { cleaned }
}

#[derive(Clone, serde::Serialize)]
struct AttachmentProgress { request_id: String, phase: &'static str }
fn progress(app: &AppHandle, request_id: &str, phase: &'static str) {
    let _ = app.emit("attachment-progress", AttachmentProgress { request_id: request_id.into(), phase });
}

#[tauri::command]
pub async fn cancel_attachment_download(request_id: String) -> Result<(), String> {
    cancel_download(&request_id)
}

fn register_download(request_id: &str) -> Result<oneshot::Receiver<()>, String> {
    let (sender, cancelled) = oneshot::channel();
    let mut active = downloads().lock().map_err(|_| "Download registry unavailable")?;
    if active.contains_key(request_id) {
        return Err("Download already in progress.".into());
    }
    active.insert(request_id.to_string(), sender);
    Ok(cancelled)
}

fn remove_download(request_id: &str) {
    if let Ok(mut active) = downloads().lock() {
        active.remove(request_id);
    }
}

fn cancel_download(request_id: &str) -> Result<(), String> {
    if let Some(sender) = downloads()
        .lock()
        .map_err(|_| "Download registry unavailable")?
        .remove(request_id)
    {
        let _ = sender.send(());
    }
    Ok(())
}

fn write_attachment_file(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "A file already exists at that location. Choose a different name.".to_string()
            } else {
                format!("Could not create file: {e}")
            }
        })?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!("Could not save attachment: {e}"));
    }
    Ok(())
}

#[tauri::command]
pub async fn save_message_attachment(app: AppHandle, state: State<'_, AppState>, thread_id: String, message_id: String, part_id: String, request_id: String) -> Result<String, String> {
    let (account, provider_id) = attachment_context(&state, &thread_id, &message_id)?;
    let mut cancelled = register_download(&request_id)?;
    let result = async {
        progress(&app, &request_id, "preparing");
        let entries = tokio::select! {
            _ = &mut cancelled => return Ok("cancelled".into()),
            result = state.gmail_provider.list_attachments(&account, &provider_id) => result.map_err(|e| e.to_string())?,
        };
        let entry = entries.iter().find(|entry| entry.part_id == part_id).ok_or("Attachment no longer available.")?;
        let filename = safe_filename(&entry.filename);
        progress(&app, &request_id, "choose_location");
        let dialog = tokio::task::spawn_blocking(move || rfd::FileDialog::new().set_file_name(&filename).save_file());
        let path = tokio::select! {
            _ = &mut cancelled => return Ok("cancelled".into()),
            result = dialog => result.map_err(|_| "Could not open the save dialog.")?,
        };
        let Some(path) = path else { return Ok("cancelled".into()); };
        progress(&app, &request_id, "downloading");
        let bytes = tokio::select! {
            _ = &mut cancelled => return Ok("cancelled".into()),
            result = state.gmail_provider.download_attachment(&account, &provider_id, &part_id) => result.map_err(|e| e.to_string())?,
        };
        if cancelled.try_recv().is_ok() { return Ok("cancelled".into()); }
        progress(&app, &request_id, "saving");
        write_attachment_file(&path, &bytes)?;
        progress(&app, &request_id, "saved");
        Ok("saved".into())
    }.await;
    remove_download(&request_id);
    result
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use chrono::Utc;
    use hearth_core::{Account, EmailAddress, FetchedThread, InMemorySecretStore, Message, Thread};
    use std::sync::Arc;

    fn sample_thread(account: &Account, suffix: &str, has_attachments: bool) -> FetchedThread {
        let now = Utc::now();
        FetchedThread {
            thread: Thread {
                id: format!("thr-{suffix}"),
                account_id: account.id.clone(),
                provider_thread_id: format!("g-thr-{suffix}"),
                subject: "Quarterly report".into(),
                snippet: "Attached".into(),
                participants: vec![],
                category_id: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec![],
                ai_confidence: None,
                ai_provider_id: None,
                created_at: now,
                updated_at: now,
            },
            labels: vec![],
            messages: vec![Message {
                id: format!("msg-{suffix}"),
                thread_id: format!("thr-{suffix}"),
                account_id: account.id.clone(),
                provider_message_id: format!("g-msg-{suffix}"),
                from_addr: EmailAddress { name: None, email: "sender@example.test".into() },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Quarterly report".into(),
                snippet: "Attached".into(),
                body_text: Some("See attached".into()),
                body_html: None,
                sent_at: now,
                is_unread: false,
                is_draft: false,
                has_attachments,
                headers_json: None,
                label_ids: vec![],
                created_at: now,
            }],
        }
    }

    fn sample_account(id: &str, provider: MailProviderKind) -> Account {
        let now = Utc::now();
        Account {
            id: id.into(),
            provider,
            email: format!("{id}@example.test"),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn safe_filename_sanitizes_traversal_control_chars_and_reserved_names() {
        assert_eq!(safe_filename("../../etc/passwd"), "passwd");
        assert_eq!(safe_filename(r"C:\Users\alice\report.pdf"), "report.pdf");
        assert_eq!(safe_filename("a\x00b\nc:d.txt"), "abcd.txt");
        assert_eq!(safe_filename(""), "attachment");
        assert_eq!(safe_filename("   "), "attachment");
        assert_eq!(safe_filename("."), "attachment");
        assert_eq!(safe_filename(".."), "attachment");
        assert_eq!(safe_filename("../.."), "attachment");

        let long_name = "a".repeat(250);
        assert_eq!(safe_filename(&long_name).chars().count(), 200);
        assert_eq!(safe_filename("résumé 2026.pdf"), "résumé 2026.pdf");
    }

    #[test]
    fn attachment_context_rejects_demo_mode_missing_and_non_gmail() {
        let dir = std::env::temp_dir().join(format!("hearth-att-ctx-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let demo_state = AppState::in_memory_demo_for_test(dir.join("demo-config.toml"));
        let demo_err = attachment_context(&demo_state, "thr-demo-1", "msg-thr-demo-1").unwrap_err();
        assert_eq!(demo_err, "Attachments are unavailable in demo mode.");

        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("real-config.toml"),
        );

        let outlook = sample_account("acc-outlook", MailProviderKind::Outlook);
        storage::upsert_account(&state.db, &outlook).unwrap();
        storage::upsert_fetched_threads(&state.db, &[sample_thread(&outlook, "1", true)], &[]).unwrap();
        let outlook_err = attachment_context(&state, "thr-1", "msg-1").unwrap_err();
        assert_eq!(outlook_err, "Attachments are unavailable for this provider.");

        let gmail = sample_account("acc-gmail", MailProviderKind::Gmail);
        storage::upsert_account(&state.db, &gmail).unwrap();
        let no_att_thread = sample_thread(&gmail, "2", false);
        storage::upsert_fetched_threads(&state.db, &[no_att_thread], &[]).unwrap();
        assert_eq!(
            attachment_context(&state, "thr-2", "msg-2").unwrap_err(),
            "This message has no available attachments."
        );

        let ok_thread = sample_thread(&gmail, "3", true);
        storage::upsert_fetched_threads(&state.db, &[ok_thread], &[]).unwrap();
        let (acc, provider_msg_id) = attachment_context(&state, "thr-3", "msg-3").unwrap();
        assert_eq!(acc.id, "acc-gmail");
        assert_eq!(provider_msg_id, "g-msg-3");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancellation_registry_tracks_and_signals_active_downloads() {
        let req_id = format!("req-{}", uuid::Uuid::new_v4());
        let mut rx = register_download(&req_id).expect("register download");
        assert_eq!(
            register_download(&req_id).unwrap_err(),
            "Download already in progress."
        );

        cancel_download(&req_id).expect("cancel active download");
        assert!(rx.try_recv().is_ok());

        // Cancelling an already-removed or unknown id is a safe no-op.
        cancel_download(&req_id).expect("idempotent cancel");

        // Can re-register once removed, and remove_download cleans up without signalling.
        let _rx2 = register_download(&req_id).expect("re-register after cancel");
        remove_download(&req_id);
        let _rx3 = register_download(&req_id).expect("re-register after remove");
        remove_download(&req_id);
    }

    #[test]
    fn write_attachment_file_creates_new_and_rejects_duplicate() {
        let dir = std::env::temp_dir().join(format!("hearth-att-write-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("invoice.pdf");

        write_attachment_file(&path, b"first-payload").expect("initial write succeeds");
        assert_eq!(std::fs::read(&path).unwrap(), b"first-payload");

        let err = write_attachment_file(&path, b"overwrite-attempt").unwrap_err();
        assert_eq!(
            err,
            "A file already exists at that location. Choose a different name."
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"first-payload");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
