pub mod commands;
pub mod events;
pub mod state;

use std::path::PathBuf;

use hearth_core::{default_config_path, Database, APP_SUPPORT_DIR_NAME};
use state::AppState;

pub const ALL_COMMAND_NAMES: &[&str] = &[
    "list_accounts",
    "start_oauth_login",
    "remove_account",
    "trigger_sync",
    "list_categories",
    "list_threads",
    "get_thread",
    "enqueue_op",
    "undo_op",
    "send_message",
    "classify_thread",
    "check_classifier_health",
    "generate_draft",
    "get_config",
    "save_config",
    "get_privacy_badge",
    "list_network_log",
    "set_provider_secret",
    "has_provider_secret",
    "delete_provider_secret",
];

fn resolve_db_path() -> PathBuf {
    dirs_fallback_data_dir()
        .join(APP_SUPPORT_DIR_NAME)
        .join("hearth-mail.sqlite3")
}

fn dirs_fallback_data_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join("Library/Application Support"))
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let config_path = default_config_path().unwrap_or_else(|_| PathBuf::from("config.toml"));
    let db_path = resolve_db_path();
    let db = Database::open_file(&db_path).expect("failed to initialize Hearth Mail SQLite database");
    let app_state = AppState::new(db, AppState::default_keychain(), config_path)
        .expect("failed to initialize Hearth Mail state");

    tauri::Builder::default()
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            commands::list_accounts,
            commands::start_oauth_login,
            commands::remove_account,
            commands::trigger_sync,
            commands::list_categories,
            commands::list_threads,
            commands::get_thread,
            commands::enqueue_op,
            commands::undo_op,
            commands::send_message,
            commands::classify_thread,
            commands::check_classifier_health,
            commands::generate_draft,
            commands::get_config,
            commands::save_config,
            commands::get_privacy_badge,
            commands::list_network_log,
            commands::set_provider_secret,
            commands::has_provider_secret,
            commands::delete_provider_secret,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hearth Mail");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{validate_send_request, SendMessageRequest};
    use hearth_core::{EmailAddress, HearthError, InMemorySecretStore};
    use std::sync::Arc;

    #[test]
    fn send_command_requires_explicit_user_confirmation() {
        let req = SendMessageRequest {
            account_id: "acc-1".to_string(),
            to: vec![EmailAddress {
                name: None,
                email: "friend@example.com".to_string(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: "Hello".to_string(),
            body_text: "Test".to_string(),
            body_html: None,
            in_reply_to_message_id: None,
            thread_id: None,
            user_confirmed_send: false,
        };
        assert!(matches!(
            validate_send_request(req),
            Err(HearthError::ExplicitSendConfirmationRequired)
        ));
    }

    #[test]
    fn app_state_updates_and_persists_config() {
        let dir = std::env::temp_dir().join(format!("hearth-tauri-test-{}", uuid::Uuid::new_v4()));
        let cfg_path = dir.join("config.toml");
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, cfg_path.clone());

        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        let saved = state.update_config(cfg).unwrap();
        assert!(saved.privacy.local_only_mode);
        assert!(cfg_path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn provider_factory_returns_expected_mail_provider() {
        let gmail = commands::provider_for_kind(hearth_core::MailProviderKind::Gmail);
        assert_eq!(gmail.id(), "gmail");
        let outlook = commands::provider_for_kind(hearth_core::MailProviderKind::Outlook);
        assert_eq!(outlook.id(), "outlook");
    }

    #[test]
    fn command_and_event_constants_are_non_empty_and_unique() {
        let mut sorted = ALL_COMMAND_NAMES.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), ALL_COMMAND_NAMES.len());

        let events = [
            events::EVENT_SYNC_PROGRESS,
            events::EVENT_THREAD_UPDATED,
            events::EVENT_OP_STATUS,
            events::EVENT_NETWORK_LOGGED,
            events::EVENT_PROVIDER_HEALTH,
            events::EVENT_CONFIG_UPDATED,
        ];
        for e in events {
            assert!(e.starts_with("hearth://"));
        }
    }
}
