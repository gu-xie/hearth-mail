//! Built-in auto-updater.
//!
//! Checks start at [`UPDATE_ENDPOINT`], and downloads start at this repository's GitHub release
//! URLs. Both can follow redirects to GitHub's release asset hosts. Each check and download is
//! recorded in `network_log` with `purpose = external_approved` and `user_approved = true`.
//! While `privacy.local_only_mode` is on, nothing is requested at all.
//!
//! Installing is never automatic: [`install_update`] only runs when the user clicks
//! "Download & Restart", and the frontend relaunches the app afterwards.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::UpdaterExt;

use hearth_core::{AppConfig, NetworkLogEntry, NetworkLogPurpose};

use crate::events::{NetworkLoggedEvent, EVENT_NETWORK_LOGGED, EVENT_UPDATE_STATUS};
use crate::state::AppState;

/// The fixed starting URL for update checks.
pub const UPDATE_ENDPOINT: &str =
    "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json";

const RELEASE_DOWNLOAD_PATH: &str = "/gu-xie/hearth-mail/releases/download/";
const MAX_UPDATE_REDIRECTS: usize = 5;

fn is_https_update_url(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_release_download_url(url: &url::Url) -> bool {
    is_https_update_url(url)
        && url.host_str() == Some("github.com")
        && url.path().starts_with(RELEASE_DOWNLOAD_PATH)
        && url.query().is_none()
}

fn is_update_redirect_allowed(url: &url::Url) -> bool {
    is_release_download_url(url)
        || (is_https_update_url(url)
            && matches!(
                url.host_str(),
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
            ))
}

fn configure_update_client(builder: updater_reqwest::ClientBuilder) -> updater_reqwest::ClientBuilder {
    // The plugin applies this hook to both manifest checks and artifact downloads.
    builder
        .https_only(true)
        .redirect(updater_reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > MAX_UPDATE_REDIRECTS {
                attempt.error("Too many GitHub update redirects")
            } else if is_update_redirect_allowed(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("GitHub update redirected outside approved release destinations")
            }
        }))
}

fn summarize_update_error(error: tauri_plugin_updater::Error) -> String {
    match error {
        tauri_plugin_updater::Error::Reqwest(error) => error.without_url().to_string(),
        error => error.to_string(),
    }
}

/// `provider_id` recorded in `network_log` for updater traffic.
pub const UPDATER_PROVIDER_ID: &str = "hearth-updater";

/// Delay before the first automatic check after launch, so startup stays quiet and fast.
pub const AUTO_CHECK_INITIAL_DELAY: Duration = Duration::from_secs(15);
/// Interval between automatic checks while the app stays open.
pub const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateCheckStatus {
    /// No check has run yet in this session.
    Idle,
    UpToDate,
    Available,
    /// Checks are blocked because `privacy.local_only_mode` is on. Nothing was requested.
    Disabled,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub status: UpdateCheckStatus,
    pub current_version: String,
    pub available_version: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub checked_at: Option<DateTime<Utc>>,
    pub error: Option<String>,
}

impl UpdateCheckResult {
    pub fn idle(current_version: &str) -> Self {
        Self {
            status: UpdateCheckStatus::Idle,
            current_version: current_version.to_string(),
            available_version: None,
            notes: None,
            pub_date: None,
            checked_at: None,
            error: None,
        }
    }
}

/// Metadata of an update announced by `latest.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AvailableUpdate {
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
}

/// Abstraction over the update source so the gating and logging logic is testable without network.
#[async_trait]
pub trait UpdateSource: Send + Sync {
    async fn check(&self) -> Result<Option<AvailableUpdate>, String>;
}

/// Update checks are allowed unless the user turned on local-only mode.
pub fn update_checks_allowed(config: &AppConfig) -> bool {
    !config.privacy.local_only_mode
}

/// Background checks additionally require `updates.auto_check`.
pub fn auto_check_allowed(config: &AppConfig) -> bool {
    update_checks_allowed(config) && config.updates.auto_check
}

/// Builds the `network_log` row for one updater request to `url`.
pub fn updater_network_log_entry(
    url: &str,
    status_code: Option<u16>,
    bytes_received: u64,
    duration: Duration,
    error: Option<String>,
) -> NetworkLogEntry {
    let (host, path) = match url::Url::parse(url) {
        Ok(parsed) => (
            parsed.host_str().unwrap_or_default().to_string(),
            parsed.path().to_string(),
        ),
        Err(_) => (String::new(), url.to_string()),
    };
    NetworkLogEntry {
        id: uuid::Uuid::new_v4().to_string(),
        purpose: NetworkLogPurpose::ExternalApproved,
        provider_id: UPDATER_PROVIDER_ID.to_string(),
        method: "GET".to_string(),
        host,
        path,
        status_code,
        bytes_sent: 0,
        bytes_received,
        duration_ms: duration.as_millis().min(u128::from(u64::MAX)) as u64,
        user_approved: true,
        error,
        created_at: Utc::now(),
    }
}

/// Runs one update check: refuses in local-only mode, otherwise queries `source`, records the
/// request in `network_log`, and returns the result plus the logged row (if any).
pub async fn run_update_check(
    state: &AppState,
    source: &dyn UpdateSource,
    current_version: &str,
) -> Result<(UpdateCheckResult, Option<NetworkLogEntry>), String> {
    let config = state.read_config()?;
    if !update_checks_allowed(&config) {
        return Ok((
            UpdateCheckResult {
                status: UpdateCheckStatus::Disabled,
                checked_at: Some(Utc::now()),
                ..UpdateCheckResult::idle(current_version)
            },
            None,
        ));
    }

    let started = Instant::now();
    let outcome = source.check().await;
    let elapsed = started.elapsed();

    let (status_code, error) = match &outcome {
        Ok(_) => (Some(200), None),
        Err(err) => (None, Some(err.clone())),
    };
    let entry = updater_network_log_entry(UPDATE_ENDPOINT, status_code, 0, elapsed, error.clone());
    state.db.insert_network_log(&entry).map_err(|e| e.to_string())?;

    let checked_at = Some(Utc::now());
    let result = match outcome {
        Ok(Some(update)) => UpdateCheckResult {
            status: UpdateCheckStatus::Available,
            available_version: Some(update.version),
            notes: update.notes,
            pub_date: update.pub_date,
            checked_at,
            ..UpdateCheckResult::idle(current_version)
        },
        Ok(None) => UpdateCheckResult {
            status: UpdateCheckStatus::UpToDate,
            checked_at,
            ..UpdateCheckResult::idle(current_version)
        },
        Err(err) => UpdateCheckResult {
            status: UpdateCheckStatus::Error,
            checked_at,
            error: Some(err),
            ..UpdateCheckResult::idle(current_version)
        },
    };
    Ok((result, Some(entry)))
}

/// Session state: the last check result and the update handle the user may choose to install.
pub struct UpdaterState {
    last: Mutex<Option<UpdateCheckResult>>,
    pending: Mutex<Option<tauri_plugin_updater::Update>>,
    check_lock: tokio::sync::Mutex<()>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            last: Mutex::new(None),
            pending: Mutex::new(None),
            check_lock: tokio::sync::Mutex::new(()),
        }
    }
}

/// [`UpdateSource`] backed by `tauri-plugin-updater`, pinned to [`UPDATE_ENDPOINT`].
struct TauriUpdateSource<'a> {
    app: &'a AppHandle,
    pending: &'a Mutex<Option<tauri_plugin_updater::Update>>,
}

#[async_trait]
impl UpdateSource for TauriUpdateSource<'_> {
    async fn check(&self) -> Result<Option<AvailableUpdate>, String> {
        let endpoint = url::Url::parse(UPDATE_ENDPOINT).map_err(|e| e.to_string())?;
        let updater = self
            .app
            .updater_builder()
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?
            .timeout(Duration::from_secs(30))
            .configure_client(configure_update_client)
            .build()
            .map_err(|e| e.to_string())?;
        let found = updater.check().await.map_err(summarize_update_error)?;
        if found
            .as_ref()
            .is_some_and(|update| !is_release_download_url(&update.download_url))
        {
            return Err("Update manifest points outside Hearth Mail GitHub releases".to_string());
        }
        let meta = found.as_ref().map(|u| AvailableUpdate {
            version: u.version.clone(),
            notes: u.body.clone(),
            pub_date: u.raw_json.get("pub_date").and_then(|v| v.as_str()).map(str::to_string),
        });
        if let Ok(mut pending) = self.pending.lock() {
            *pending = found;
        }
        Ok(meta)
    }
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Shared by the command and the background scheduler.
pub async fn check_and_emit(
    app: &AppHandle,
    state: &AppState,
    updater: &UpdaterState,
) -> Result<UpdateCheckResult, String> {
    let _guard = updater.check_lock.lock().await;
    let source = TauriUpdateSource {
        app,
        pending: &updater.pending,
    };
    let (result, entry) = run_update_check(state, &source, &current_version(app)).await?;
    if result.status != UpdateCheckStatus::Available {
        if let Ok(mut pending) = updater.pending.lock() {
            *pending = None;
        }
    }
    if let Some(entry) = entry {
        let _ = app.emit(EVENT_NETWORK_LOGGED, NetworkLoggedEvent { entry });
    }
    if let Ok(mut last) = updater.last.lock() {
        *last = Some(result.clone());
    }
    let _ = app.emit(EVENT_UPDATE_STATUS, result.clone());
    Ok(result)
}

/// Spawns the background checker: one check shortly after launch, then once a day, each only
/// when `updates.auto_check` is on and local-only mode is off.
pub fn spawn_auto_checker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(AUTO_CHECK_INITIAL_DELAY).await;
        loop {
            let state = app.state::<AppState>();
            let allowed = state.read_config().map(|c| auto_check_allowed(&c)).unwrap_or(false);
            if allowed {
                let updater = app.state::<UpdaterState>();
                if let Err(err) = check_and_emit(&app, &state, &updater).await {
                    tracing::warn!("automatic update check failed: {err}");
                }
            }
            tokio::time::sleep(AUTO_CHECK_INTERVAL).await;
        }
    });
}

#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    state: State<'_, AppState>,
    updater: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    check_and_emit(&app, &state, &updater).await
}

#[tauri::command]
pub async fn get_update_status(
    app: AppHandle,
    updater: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let last = updater
        .last
        .lock()
        .map_err(|_| "updater state lock poisoned".to_string())?
        .clone();
    Ok(last.unwrap_or_else(|| UpdateCheckResult::idle(&current_version(&app))))
}

/// Downloads, verifies (Ed25519 signature against the bundled public key) and installs the
/// update found by the last check. Only called from the user's "Download & Restart" click; the
/// frontend relaunches the app once this resolves.
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    updater: State<'_, UpdaterState>,
) -> Result<(), String> {
    let config = state.read_config()?;
    if !update_checks_allowed(&config) {
        return Err("Updates are disabled while local-only mode is on".to_string());
    }
    let update = updater
        .pending
        .lock()
        .map_err(|_| "updater state lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "No update is available. Check for updates first.".to_string())?;

    let download_url = update.download_url.to_string();
    let started = Instant::now();
    let mut received: u64 = 0;
    let outcome = update
        .download_and_install(|chunk, _total| received += chunk as u64, || {})
        .await
        .map_err(summarize_update_error);

    let entry = updater_network_log_entry(
        &download_url,
        outcome.as_ref().ok().map(|_| 200),
        received,
        started.elapsed(),
        outcome.as_ref().err().cloned(),
    );
    state.db.insert_network_log(&entry).map_err(|e| e.to_string())?;
    let _ = app.emit(EVENT_NETWORK_LOGGED, NetworkLoggedEvent { entry });
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::InMemorySecretStore;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct FakeSource {
        calls: AtomicUsize,
        response: Result<Option<AvailableUpdate>, String>,
    }

    impl FakeSource {
        fn new(response: Result<Option<AvailableUpdate>, String>) -> Self {
            Self {
                calls: AtomicUsize::new(0),
                response,
            }
        }
    }

    #[async_trait]
    impl UpdateSource for FakeSource {
        async fn check(&self) -> Result<Option<AvailableUpdate>, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.response.clone()
        }
    }

    fn test_state() -> AppState {
        let dir = std::env::temp_dir().join(format!("hearth-updater-test-{}", uuid::Uuid::new_v4()));
        AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), dir.join("config.toml"))
    }

    #[test]
    fn updater_limits_release_urls_and_redirect_destinations() {
        let release = url::Url::parse(
            "https://github.com/gu-xie/hearth-mail/releases/download/v0.4.0/hearth.app.tar.gz",
        )
        .unwrap();
        assert!(is_release_download_url(&release));
        assert!(is_update_redirect_allowed(&release));
        for host in ["objects.githubusercontent.com", "release-assets.githubusercontent.com"] {
            let asset = url::Url::parse(&format!("https://{host}/asset?signature=synthetic")).unwrap();
            assert!(!is_release_download_url(&asset));
            assert!(is_update_redirect_allowed(&asset));
        }

        for rejected in [
            "http://release-assets.githubusercontent.com/asset",
            "https://release-assets.githubusercontent.com:8443/asset",
            "https://name@objects.githubusercontent.com/asset",
            "https://objects.githubusercontent.com.example.test/asset",
            "https://github.com/other/hearth-mail/releases/download/v1/asset",
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.4.0",
            "https://github.com/gu-xie/hearth-mail/releases/download/v1/asset?redirect=example",
        ] {
            let url = url::Url::parse(rejected).unwrap();
            assert!(!is_release_download_url(&url), "{rejected}");
            assert!(!is_update_redirect_allowed(&url), "{rejected}");
        }
    }

    #[test]
    fn endpoint_is_the_single_approved_github_url() {
        assert_eq!(
            UPDATE_ENDPOINT,
            "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json"
        );
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let endpoints = conf["plugins"]["updater"]["endpoints"]
            .as_array()
            .expect("updater endpoints configured");
        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0], UPDATE_ENDPOINT);
        assert!(
            !UPDATE_ENDPOINT.contains("{{"),
            "endpoint must not template in version/target/arch identifiers"
        );
        let pubkey = conf["plugins"]["updater"]["pubkey"].as_str().unwrap_or_default();
        assert!(!pubkey.is_empty(), "updater public key must be configured");
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], true);

        // The plugin parses this at startup; a malformed block would abort the app.
        let plugin_cfg: tauri_plugin_updater::Config =
            serde_json::from_value(conf["plugins"]["updater"].clone())
                .expect("plugins.updater deserializes into the plugin's Config");
        assert!(plugin_cfg.require_signed_version);
        assert_eq!(plugin_cfg.endpoints.len(), 1);
        assert_eq!(plugin_cfg.endpoints[0].as_str(), UPDATE_ENDPOINT);
    }

    #[test]
    fn local_only_mode_and_auto_check_gate_checks() {
        let mut cfg = AppConfig::default();
        assert!(update_checks_allowed(&cfg));
        assert!(auto_check_allowed(&cfg));

        cfg.updates.auto_check = false;
        assert!(update_checks_allowed(&cfg), "manual checks stay available");
        assert!(!auto_check_allowed(&cfg));

        cfg.updates.auto_check = true;
        cfg.privacy.local_only_mode = true;
        assert!(!update_checks_allowed(&cfg));
        assert!(!auto_check_allowed(&cfg));
    }

    #[tokio::test]
    async fn check_in_local_only_mode_makes_no_request_and_logs_nothing() {
        let state = test_state();
        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        state.update_config(cfg).unwrap();

        let source = FakeSource::new(Ok(None));
        let (result, entry) = run_update_check(&state, &source, "0.2.1").await.unwrap();
        assert_eq!(result.status, UpdateCheckStatus::Disabled);
        assert!(entry.is_none());
        assert_eq!(source.calls.load(Ordering::SeqCst), 0);
        assert!(state.db.list_network_log(10).unwrap().is_empty());
    }

    #[tokio::test]
    async fn available_update_is_reported_and_logged_as_external_approved() {
        let state = test_state();
        let source = FakeSource::new(Ok(Some(AvailableUpdate {
            version: "0.3.0".to_string(),
            notes: Some("Bug fixes".to_string()),
            pub_date: Some("2026-12-14T20:00:00Z".to_string()),
        })));
        let (result, entry) = run_update_check(&state, &source, "0.2.1").await.unwrap();
        assert_eq!(result.status, UpdateCheckStatus::Available);
        assert_eq!(result.current_version, "0.2.1");
        assert_eq!(result.available_version.as_deref(), Some("0.3.0"));
        assert_eq!(result.notes.as_deref(), Some("Bug fixes"));
        assert!(result.checked_at.is_some());

        let entry = entry.expect("check is logged");
        let rows = state.db.list_network_log(10).unwrap();
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.id, entry.id);
        assert_eq!(row.purpose, NetworkLogPurpose::ExternalApproved);
        assert!(row.user_approved);
        assert_eq!(row.provider_id, UPDATER_PROVIDER_ID);
        assert_eq!(row.method, "GET");
        assert_eq!(row.host, "github.com");
        assert_eq!(row.path, "/gu-xie/hearth-mail/releases/latest/download/latest.json");
        assert_eq!(row.bytes_sent, 0);
        assert_eq!(row.status_code, Some(200));
    }

    #[tokio::test]
    async fn up_to_date_and_failed_checks_are_also_logged() {
        let state = test_state();
        let (result, _) = run_update_check(&state, &FakeSource::new(Ok(None)), "0.2.1")
            .await
            .unwrap();
        assert_eq!(result.status, UpdateCheckStatus::UpToDate);
        assert!(result.available_version.is_none());

        let (result, _) = run_update_check(
            &state,
            &FakeSource::new(Err("network unreachable".to_string())),
            "0.2.1",
        )
        .await
        .unwrap();
        assert_eq!(result.status, UpdateCheckStatus::Error);
        assert_eq!(result.error.as_deref(), Some("network unreachable"));

        let rows = state.db.list_network_log(10).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.purpose == NetworkLogPurpose::ExternalApproved
            && r.user_approved
            && r.host == "github.com"));
        assert!(rows
            .iter()
            .any(|r| r.error.as_deref() == Some("network unreachable") && r.status_code.is_none()));
    }

    #[test]
    fn download_log_entry_records_download_host_and_bytes() {
        let entry = updater_network_log_entry(
            "https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-macos-aarch64.app.tar.gz",
            Some(200),
            1234,
            Duration::from_millis(42),
            None,
        );
        assert_eq!(entry.host, "github.com");
        assert!(entry.path.ends_with(".app.tar.gz"));
        assert_eq!(entry.bytes_received, 1234);
        assert_eq!(entry.duration_ms, 42);
        assert_eq!(entry.purpose, NetworkLogPurpose::ExternalApproved);
        assert!(entry.user_approved);
    }

    #[test]
    fn check_result_serializes_with_snake_case_status() {
        let json = serde_json::to_value(UpdateCheckResult::idle("0.2.1")).unwrap();
        assert_eq!(json["status"], "idle");
        assert_eq!(json["current_version"], "0.2.1");
        let json = serde_json::to_value(UpdateCheckStatus::UpToDate).unwrap();
        assert_eq!(json, "up_to_date");
    }
}
