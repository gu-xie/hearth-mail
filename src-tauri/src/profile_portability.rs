use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use hearth_core::{
    export_settings_profile as core_export_settings_profile,
    import_settings_profile as core_import_settings_profile, AppConfig, ExportedSettingsProfile,
    ProfilePortabilitySummary,
};

use crate::commands::{HearthEventSink, TauriEventSink};
use crate::events::ConfigUpdatedEvent;
use crate::send_helper::{BackgroundSendHelperState, METADATA_SEND_HELPER_DISABLED_NOTIFIED};
use crate::state::AppState;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportSettingsProfileResult {
    pub config: AppConfig,
    pub summary: ProfilePortabilitySummary,
}

/// Core implementation of `export_settings_profile` (pure local operation, zero network calls).
pub fn export_settings_profile_with_state(
    state: &AppState,
) -> Result<ExportedSettingsProfile, String> {
    let config = state.read_config()?;
    core_export_settings_profile(&config).map_err(|e| e.to_string())
}

/// Core implementation of `import_settings_profile` (pure local operation, zero network calls).
pub fn import_settings_profile_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    toml_content: &str,
) -> Result<ImportSettingsProfileResult, String> {
    let current = state.read_config()?;
    let prev_helper_enabled = current.sending.background_send_helper_enabled;
    let (merged, summary) =
        core_import_settings_profile(&current, toml_content).map_err(|e| e.to_string())?;
    let saved = state.update_config(merged)?;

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

    sink.emit_config_updated(ConfigUpdatedEvent {
        config: saved.clone(),
    });

    Ok(ImportSettingsProfileResult {
        config: saved,
        summary,
    })
}

#[tauri::command]
pub async fn export_settings_profile(
    state: State<'_, AppState>,
) -> Result<ExportedSettingsProfile, String> {
    export_settings_profile_with_state(&state)
}

#[tauri::command]
pub async fn import_settings_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    toml_content: String,
) -> Result<ImportSettingsProfileResult, String> {
    let sink = TauriEventSink::new(app.clone());
    let result = import_settings_profile_with_sink(&state, &sink, &toml_content)?;
    crate::window_craft::sync_app_theme(&app, result.config.layout.theme);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::events::{
        NetworkLoggedEvent, ProviderHealthEvent, SyncProgressEvent,
    };
    use hearth_core::{InMemorySecretStore, LayoutDensity, ThemeMode};
    use hearth_ops::{OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent};

    #[derive(Default)]
    struct TestSink {
        config_updates: Mutex<Vec<ConfigUpdatedEvent>>,
    }

    impl OpEventSink for TestSink {
        fn on_thread_updated(&self, _event: OpsThreadUpdatedEvent) {}
        fn on_op_status(&self, _event: OpsStatusEvent) {}
    }

    impl HearthEventSink for TestSink {
        fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
        fn emit_network_logged(&self, _event: NetworkLoggedEvent) {}
        fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
        fn emit_config_updated(&self, event: ConfigUpdatedEvent) {
            self.config_updates.lock().unwrap().push(event);
        }
    }

    #[test]
    fn export_and_import_settings_profile_makes_zero_network_calls_and_emits_config_updated() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-profile-portability-test-{}",
            uuid::Uuid::new_v4()
        ));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let sink = TestSink::default();

        let mut cfg = state.read_config().expect("read default config");
        cfg.layout.theme = ThemeMode::Dark;
        cfg.layout.density = LayoutDensity::Compact;
        cfg.privacy.local_only_mode = true;
        cfg.sending.delay_seconds = 30;
        cfg.onboarding.completed = true;
        state.update_config(cfg.clone()).expect("save source cfg");

        let exported = export_settings_profile_with_state(&state).expect("export succeeds");
        assert_eq!(exported.filename, "hearth-profile.toml");
        assert!(exported.toml.contains("local_only_mode = true"));
        assert!(!exported.toml.contains("api_key"));

        // Reset local config on "second machine" while keeping onboarding = true.
        let mut machine2 = AppConfig::default();
        machine2.onboarding.completed = true;
        state.update_config(machine2).expect("reset cfg");

        let imported = import_settings_profile_with_sink(&state, &sink, &exported.toml)
            .expect("import succeeds");
        assert_eq!(imported.config.layout.theme, ThemeMode::Dark);
        assert_eq!(imported.config.layout.density, LayoutDensity::Compact);
        assert!(imported.config.privacy.local_only_mode);
        assert_eq!(imported.config.sending.delay_seconds, 30);
        assert!(imported.config.onboarding.completed);

        // Zero network calls logged.
        let logs = state.db.list_network_log(50).expect("list_network_log");
        assert!(logs.is_empty(), "profile import/export must make zero network calls");

        // Config updated event emitted.
        assert_eq!(sink.config_updates.lock().unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_rejects_secrets_without_modifying_existing_config() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-profile-portability-reject-{}",
            uuid::Uuid::new_v4()
        ));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let sink = TestSink::default();

        let before = state.read_config().expect("read before");
        let bad = "[classifier.profiles.jev]\nkind = \"jev\"\napi_key = \"sk-secret\"\n";
        let err = import_settings_profile_with_sink(&state, &sink, bad)
            .expect_err("must reject api_key");
        assert!(err.contains("forbidden secret field"));

        let after = state.read_config().expect("read after");
        assert_eq!(before, after);
        assert!(sink.config_updates.lock().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
