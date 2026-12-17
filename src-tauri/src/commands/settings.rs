use tauri::{AppHandle, Emitter, Manager, State};

use hearth_core::{classify_endpoint_privacy, AppConfig, NetworkLogEntry, PrivacyBadge};

use crate::events::{
    ConfigUpdatedEvent, ResetEncryptedMailCacheResult, StorageLifecycleState, StorageStatus,
    EVENT_STORAGE_STATUS,
};
use crate::send_helper::{BackgroundSendHelperState, METADATA_SEND_HELPER_DISABLED_NOTIFIED};
use crate::state::AppState;
use crate::sync_scheduler::{SyncScheduler, SyncTrigger};

use super::{err_str, HearthEventSink, TauriEventSink};

#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    state.read_config()
}

#[tauri::command]
pub async fn save_config(
    app: AppHandle,
    state: State<'_, AppState>,
    mut config: AppConfig,
) -> Result<AppConfig, String> {
    let current = state.read_config().ok();
    let (prev_notifications_enabled, prev_helper_enabled) = current
        .as_ref()
        .map(|cfg| {
            (
                cfg.notifications.enabled,
                cfg.sending.background_send_helper_enabled,
            )
        })
        .unwrap_or((false, true));
    // CalDAV account bindings are managed exclusively via dedicated CalDAV IPC commands
    // (never overwritten or stripped by webview Settings saves / undo).
    if let Some(prev) = current {
        config.calendar.caldav_accounts = prev.calendar.caldav_accounts;
    }
    let saved = state.update_config(config)?;
    crate::window_craft::sync_app_theme(&app, saved.layout.theme);
    if prev_helper_enabled != saved.sending.background_send_helper_enabled {
        let status = state
            .send_helper
            .sync_with_config(saved.sending.background_send_helper_enabled);
        if status.state == BackgroundSendHelperState::Registered && state.is_storage_ready() {
            let _ = state
                .db
                .set_metadata(METADATA_SEND_HELPER_DISABLED_NOTIFIED, "0");
        }
    }
    if state.is_storage_ready() && !prev_notifications_enabled && saved.notifications.enabled {
        let _ = crate::notifications::request_permission_if_needed(
            &state.db,
            true,
            state.demo_mode,
        );
    }
    let sink = TauriEventSink::new(app);
    sink.emit_config_updated(ConfigUpdatedEvent {
        config: saved.clone(),
    });
    Ok(saved)
}

#[tauri::command]
pub async fn get_privacy_badge(url: String) -> Result<PrivacyBadge, String> {
    classify_endpoint_privacy(&url).map_err(err_str)
}

#[tauri::command]
pub async fn list_network_log(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Vec<NetworkLogEntry>, String> {
    state.ensure_storage_ready()?;
    state
        .db
        .list_network_log(limit.unwrap_or(100))
        .map_err(err_str)
}

pub(super) fn guard_provider_secret_key(item_key: &str) -> Result<(), String> {
    if crate::state::is_protected_internal_secret_key(item_key) {
        return Err("Access to internal encryption keys is not permitted.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn set_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
    value: String,
) -> Result<(), String> {
    guard_provider_secret_key(&item_key)?;
    state.secrets.set_secret(&item_key, &value).map_err(err_str)
}

#[tauri::command]
pub async fn has_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<bool, String> {
    guard_provider_secret_key(&item_key)?;
    state.secrets.has_secret(&item_key).map_err(err_str)
}

#[tauri::command]
pub async fn delete_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<(), String> {
    guard_provider_secret_key(&item_key)?;
    state.secrets.delete_secret(&item_key).map_err(err_str)
}

/// Returns the current local encrypted storage status (`ready`, `migrating`, or `locked`).
#[tauri::command]
pub async fn get_storage_status(state: State<'_, AppState>) -> Result<StorageStatus, String> {
    Ok(state.storage_status())
}

/// Explicitly wipes ONLY the local mail database + attachment preview cache (requiring
/// `confirmed == true`), generates a fresh encryption key, recreates the encrypted DB,
/// restores recorded accounts from Keychain/Credential Manager without deleting OAuth/IMAP
/// credentials, activates the live DB handle, and triggers resync.
#[tauri::command]
pub async fn reset_encrypted_mail_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    confirmed: bool,
) -> Result<ResetEncryptedMailCacheResult, String> {
    let result = state
        .reset_encrypted_mail_cache_at(confirmed, &crate::attachments::preview_cache_root())
        .await?;
    crate::start_unlocked_runtime(&app, state.inner().clone());
    let _ = app.emit(EVENT_STORAGE_STATUS, result.status.clone());
    if result.restored_accounts > 0 {
        if let Some(scheduler) = app.try_state::<SyncScheduler>() {
            scheduler.try_send(SyncTrigger::RefreshImapWatchers);
            scheduler.try_send(SyncTrigger::All);
        }
    }
    Ok(result)
}

/// Re-attempts unlocking the existing encrypted database without modifying the file or
/// generating a new key (useful if the OS credential store was temporarily locked).
#[tauri::command]
pub async fn retry_unlock_storage(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<StorageStatus, String> {
    let status = state
        .retry_unlock_at(&crate::attachments::preview_cache_root())
        .await;
    if status.status == StorageLifecycleState::Ready {
        crate::start_unlocked_runtime(&app, state.inner().clone());
    }
    let _ = app.emit(EVENT_STORAGE_STATUS, status.clone());
    Ok(status)
}

#[tauri::command]
pub async fn set_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<f64, String> {
    let clamped = if factor.is_finite() {
        factor.clamp(0.75, 1.5)
    } else {
        1.0
    };
    window.set_zoom(clamped).map_err(|e| e.to_string())?;
    Ok(clamped)
}

