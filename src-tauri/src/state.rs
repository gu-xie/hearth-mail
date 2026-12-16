use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use chrono::{DateTime, Utc};
use hearth_classify::{ClassifyResult, ClassifierRouter};
use hearth_core::config::CONFIG_FILE_NAME;
use hearth_core::{
    classifier_profile_privacy_badge, default_config_path, draft_profile_privacy_badge,
    load_or_default_config, save_config, validate_config, AppConfig, ClassifierProfile,
    ClassifierProfileKind, Database, DraftProfile, DraftProfileKind, InMemorySecretStore,
    KeychainSecretStore, MailProvider, MailProviderKind, SecretStore, APP_SUPPORT_DIR_NAME,
};
use hearth_draft::{sqlite_network_log_sink, DraftRouter};
use hearth_mail_gmail::{
    env_oauth_client, network::DatabaseNetworkLogSink as GmailDbNetworkLogSink, GmailConfig,
    GmailProvider,
};
use hearth_mail_imap::{ImapConfig, ImapProvider};
use hearth_mail_outlook::OutlookProvider;
use hearth_ops::{OpEngine, OpEventSink};

use crate::fake_provider::FakeMailProvider;
use crate::storage;

const MAX_PRE_CANCELLED_DRAFT_IDS: usize = 64;

#[derive(Default)]
struct DraftCancelInner {
    next_token: u64,
    in_flight: HashMap<String, (u64, tokio::sync::oneshot::Sender<()>)>,
    pre_cancelled: VecDeque<String>,
}

/// Per-`AppState` cancellation registry for in-flight AI draft requests.
#[derive(Clone, Default)]
pub struct DraftCancelRegistry {
    inner: Arc<Mutex<DraftCancelInner>>,
}

/// RAII drop guard that cleans up a registered draft request entry when the request completes or drops.
pub struct DraftCancelGuard {
    registry: DraftCancelRegistry,
    request_id: String,
    token: u64,
    _keep_alive: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for DraftCancelGuard {
    fn drop(&mut self) {
        if self.request_id.is_empty() {
            return;
        }
        let mut guard = self
            .registry
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let matches = guard
            .in_flight
            .get(&self.request_id)
            .is_some_and(|(tok, _)| *tok == self.token);
        if matches {
            guard.in_flight.remove(&self.request_id);
        }
    }
}

impl DraftCancelRegistry {
    /// Registers an in-flight draft request.
    ///
    /// Returns `None` if `request_id` was already pre-cancelled before registration.
    pub fn register(
        &self,
        request_id: &str,
    ) -> Option<(tokio::sync::oneshot::Receiver<()>, DraftCancelGuard)> {
        let id = request_id.trim();
        let (tx, rx) = tokio::sync::oneshot::channel();
        if id.is_empty() {
            return Some((
                rx,
                DraftCancelGuard {
                    registry: self.clone(),
                    request_id: String::new(),
                    token: 0,
                    _keep_alive: Some(tx),
                },
            ));
        }

        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(pos) = guard.pre_cancelled.iter().position(|entry| entry == id) {
            guard.pre_cancelled.remove(pos);
            return None;
        }

        guard.next_token = guard.next_token.wrapping_add(1);
        let token = guard.next_token;
        if let Some((_, old_tx)) = guard.in_flight.insert(id.to_string(), (token, tx)) {
            let _ = old_tx.send(());
        }

        Some((
            rx,
            DraftCancelGuard {
                registry: self.clone(),
                request_id: id.to_string(),
                token,
                _keep_alive: None,
            },
        ))
    }

    /// Cancels an active draft request, or records `request_id` in the bounded pre-cancel queue
    /// if cancellation arrived before registration.
    pub fn cancel(&self, request_id: &str) {
        let id = request_id.trim();
        if id.is_empty() {
            return;
        }

        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, tx)) = guard.in_flight.remove(id) {
            let _ = tx.send(());
            return;
        }
        if !guard.pre_cancelled.iter().any(|entry| entry == id) {
            if guard.pre_cancelled.len() >= MAX_PRE_CANCELLED_DRAFT_IDS {
                guard.pre_cancelled.pop_front();
            }
            guard.pre_cancelled.push_back(id.to_string());
        }
    }

    pub fn in_flight_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .in_flight
            .len()
    }

    pub fn pre_cancelled_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .pre_cancelled
            .len()
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub secrets: Arc<dyn SecretStore>,
    pub config_path: PathBuf,
    pub config: Arc<RwLock<AppConfig>>,
    pub demo_mode: bool,
    pub fake_provider: Arc<FakeMailProvider>,
    pub gmail_provider: Arc<GmailProvider>,
    pub imap_provider: Arc<ImapProvider>,
    pub outlook_provider: Arc<OutlookProvider>,
    sync_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    op_drain_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    rate_limited_until: Arc<Mutex<HashMap<String, DateTime<Utc>>>>,
    spam_synced_accounts: Arc<Mutex<HashSet<String>>>,
    sent_backfill_in_flight: Arc<Mutex<HashSet<String>>>,
    pub v4_reclassify_lock: Arc<tokio::sync::Mutex<()>>,
    pub v6_reclassify_lock: Arc<tokio::sync::Mutex<()>>,
    pub draft_cancels: DraftCancelRegistry,
    pub send_dispatcher_notify: Arc<tokio::sync::Notify>,
    allow_quit_with_queued: Arc<AtomicBool>,
    sync_scheduler_tx: Arc<Mutex<Option<tokio::sync::mpsc::Sender<crate::sync_scheduler::SyncTrigger>>>>,
}

impl AppState {
    pub fn new(
        db: Database,
        secrets: Arc<dyn SecretStore>,
        config_path: PathBuf,
    ) -> hearth_core::Result<Self> {
        Self::with_mode(db, secrets, config_path, is_demo_mode_env())
    }

    pub fn with_mode(
        db: Database,
        secrets: Arc<dyn SecretStore>,
        config_path: PathBuf,
        demo_mode: bool,
    ) -> hearth_core::Result<Self> {
        let initial_config = load_or_default_config(&config_path)?;
        // The Keychain-imported OAuth client (Settings → Accounts & Connections) wins; the
        // legacy HEARTH_GMAIL_CLIENT_ID / HEARTH_GMAIL_CLIENT_SECRET env vars are a fallback.
        let env_client = env_oauth_client();
        let gmail_cfg = GmailConfig {
            client_id: env_client
                .as_ref()
                .map(|c| c.client_id.clone())
                .unwrap_or_default(),
            client_secret: env_client.and_then(|c| c.client_secret),
            ..GmailConfig::default()
        };
        let gmail_provider = Arc::new(GmailProvider::with_dependencies(
            gmail_cfg,
            Arc::clone(&secrets),
            Arc::new(GmailDbNetworkLogSink::new(db.clone())),
        ));
        let imap_provider = Arc::new(ImapProvider::with_dependencies(
            ImapConfig::default(),
            db.clone(),
            Arc::clone(&secrets),
        ));
        let fake_provider = Arc::new(FakeMailProvider::new());
        let outlook_provider = Arc::new(OutlookProvider::new());

        let state = Self {
            db,
            secrets,
            config_path,
            config: Arc::new(RwLock::new(initial_config)),
            demo_mode,
            fake_provider,
            gmail_provider,
            imap_provider,
            outlook_provider,
            sync_locks: Arc::new(Mutex::new(HashMap::new())),
            op_drain_locks: Arc::new(Mutex::new(HashMap::new())),
            rate_limited_until: Arc::new(Mutex::new(HashMap::new())),
            spam_synced_accounts: Arc::new(Mutex::new(HashSet::new())),
            sent_backfill_in_flight: Arc::new(Mutex::new(HashSet::new())),
            v4_reclassify_lock: Arc::new(tokio::sync::Mutex::new(())),
            v6_reclassify_lock: Arc::new(tokio::sync::Mutex::new(())),
            draft_cancels: DraftCancelRegistry::default(),
            send_dispatcher_notify: Arc::new(tokio::sync::Notify::new()),
            allow_quit_with_queued: Arc::new(AtomicBool::new(false)),
            sync_scheduler_tx: Arc::new(Mutex::new(None)),
        };

        if demo_mode {
            state.seed_demo_if_empty()?;
        }
        let _ = storage::ensure_notification_baseline(&state.db, Utc::now());

        Ok(state)
    }

    pub fn from_env() -> hearth_core::Result<Self> {
        let demo_mode = is_demo_mode_env();
        let config_path = resolve_config_path();
        let db_path = resolve_db_path_for_startup();
        let db = Database::open_file(&db_path)?;
        let secrets: Arc<dyn SecretStore> = if demo_mode {
            Arc::new(InMemorySecretStore::new())
        } else {
            Self::default_keychain()
        };
        Self::with_mode(db, secrets, config_path, demo_mode)
    }

    pub fn in_memory_for_test(secrets: Arc<dyn SecretStore>, config_path: PathBuf) -> Self {
        let db = Database::open_in_memory().expect("in-memory sqlite db");
        Self::with_mode(db, secrets, config_path, false).expect("test app state")
    }

    pub fn in_memory_demo_for_test(config_path: PathBuf) -> Self {
        let db = Database::open_in_memory().expect("in-memory sqlite db");
        let secrets = Arc::new(InMemorySecretStore::new());
        Self::with_mode(db, secrets, config_path, true).expect("demo test app state")
    }

    pub fn default_keychain() -> Arc<dyn SecretStore> {
        Arc::new(KeychainSecretStore::default())
    }

    pub fn seed_demo_if_empty(&self) -> hearth_core::Result<()> {
        if !self.db.list_accounts()?.is_empty() {
            return Ok(());
        }
        for account in self.fake_provider.demo_accounts() {
            storage::upsert_account(&self.db, &account)?;
            let details = self.fake_provider.sync_detailed(&account)?;
            let new_msgs = storage::upsert_fetched_threads_with_new_messages(
                &self.db,
                &details.fetched_threads,
                &[],
            )?;
            let ids: Vec<String> = new_msgs.into_iter().map(|m| m.message_id).collect();
            let _ = storage::mark_messages_notification_seen(
                &self.db,
                &account.id,
                &ids,
                &std::collections::HashSet::new(),
                Utc::now(),
            );
            storage::update_account_sync(
                &self.db,
                &account.id,
                details.result.new_sync_cursor.as_deref(),
                Utc::now(),
            )?;
            let _ = storage::refresh_gmail_categories_for_account(&self.db, &account.id)?;
        }
        Ok(())
    }

    pub fn mail_provider_for(&self, kind: MailProviderKind) -> Arc<dyn MailProvider> {
        if self.demo_mode {
            return Arc::clone(&self.fake_provider) as Arc<dyn MailProvider>;
        }
        match kind {
            MailProviderKind::Gmail => Arc::clone(&self.gmail_provider) as Arc<dyn MailProvider>,
            MailProviderKind::Imap => Arc::clone(&self.imap_provider) as Arc<dyn MailProvider>,
            MailProviderKind::Outlook => {
                Arc::clone(&self.outlook_provider) as Arc<dyn MailProvider>
            }
        }
    }

    /// Returns a per-account async mutex so overlapping sync triggers (OAuth callback,
    /// onboarding preflight, periodic scheduler, manual Cmd+R) serialize cleanly instead of
    /// firing concurrent full initial syncs that exhaust Gmail's per-user rate quota.
    pub fn account_sync_lock(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .sync_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            guard
                .entry(account_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Returns a per-account async mutex so bulk op enqueues and periodic syncs drain one
    /// account's `op_queue` sequentially instead of spawning concurrent mutation storms.
    pub fn account_op_drain_lock(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self
            .op_drain_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            guard
                .entry(account_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Records a per-account rate-limit cooldown timestamp (monotonic max).
    pub fn record_account_rate_limit(&self, account_id: &str, until: DateTime<Utc>) {
        let mut guard = self
            .rate_limited_until
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(account_id.to_string())
            .and_modify(|cur| {
                if until > *cur {
                    *cur = until;
                }
            })
            .or_insert(until);
    }

    /// Clears any local rate-limit cooldown for `account_id` (e.g. after a successful sync).
    pub fn clear_account_rate_limit(&self, account_id: &str) {
        let mut guard = self
            .rate_limited_until
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(account_id);
    }

    /// Returns the effective future rate-limit cooldown for `account_id`, combining
    /// `GmailProvider::rate_limited_until` and any op-queue cooldown.
    pub fn effective_rate_limited_until(
        &self,
        account_id: &str,
        now: DateTime<Utc>,
    ) -> Option<DateTime<Utc>> {
        let from_gmail = self.gmail_provider.rate_limited_until(account_id);
        let from_state = {
            let mut guard = self
                .rate_limited_until
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(&ts) = guard.get(account_id) {
                if ts <= now {
                    guard.remove(account_id);
                    None
                } else {
                    Some(ts)
                }
            } else {
                None
            }
        };
        match (from_gmail.filter(|&t| t > now), from_state) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }

    /// Returns `true` once per app session per account so incremental Gmail spam backfill runs
    /// once per session instead of burning quota on every 10-second poll.
    pub fn should_run_session_spam_sync(&self, account_id: &str) -> bool {
        let guard = self
            .spam_synced_accounts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        !guard.contains(account_id)
    }

    pub fn mark_session_spam_synced(&self, account_id: &str) {
        let mut guard = self
            .spam_synced_accounts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(account_id.to_string());
    }

    /// Marks `account_id` as having an active Sent backfill in flight; returns `false` if already running.
    pub fn try_begin_sent_backfill(&self, account_id: &str) -> bool {
        let mut guard = self
            .sent_backfill_in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(account_id.to_string())
    }

    pub fn finish_sent_backfill(&self, account_id: &str) {
        let mut guard = self
            .sent_backfill_in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(account_id);
    }

    pub fn op_engine(&self, event_sink: Option<Arc<dyn OpEventSink>>) -> OpEngine {
        let engine = OpEngine::new(self.db.clone());
        match event_sink {
            Some(sink) => engine.with_event_sink(sink),
            None => engine,
        }
    }

    pub fn classifier_router(&self, override_profile: Option<&str>) -> ClassifyResult<ClassifierRouter> {
        let mut cfg = self
            .read_config()
            .map_err(|msg| hearth_classify::ClassifyError::Core(hearth_core::HearthError::Config(msg)))?;
        if let Some(pid) = override_profile.map(str::trim).filter(|s| !s.is_empty()) {
            cfg.classifier.active = pid.to_string();
        }
        ClassifierRouter::from_database(cfg, Arc::clone(&self.secrets), self.db.clone())
    }

    /// Builds a `ClassifierRouter` for live thread classification that guarantees no mail text
    /// ever leaves for any cloud AI host when no non-empty API key is entered.
    pub fn classifier_router_for_inference(
        &self,
        override_profile: Option<&str>,
    ) -> ClassifyResult<ClassifierRouter> {
        let mut cfg = self
            .read_config()
            .map_err(|msg| hearth_classify::ClassifyError::Core(hearth_core::HearthError::Config(msg)))?;
        if let Some(pid) = override_profile.map(str::trim).filter(|s| !s.is_empty()) {
            cfg.classifier.active = pid.to_string();
        }
        sanitize_keyless_cloud_classifier_config(&mut cfg, self.secrets.as_ref());
        ClassifierRouter::from_database(cfg, Arc::clone(&self.secrets), self.db.clone())
    }

    pub fn draft_router(&self) -> hearth_core::Result<DraftRouter> {
        let cfg = self
            .read_config()
            .map_err(hearth_core::HearthError::Config)?;
        DraftRouter::from_config(
            &cfg,
            Arc::clone(&self.secrets),
            sqlite_network_log_sink(self.db.clone()),
        )
    }

    /// Builds a `DraftRouter` for drafting / auto-suggest that refuses to contact any cloud AI
    /// host when no non-empty API key is entered.
    pub fn draft_router_for_inference(&self) -> hearth_core::Result<DraftRouter> {
        let mut cfg = self
            .read_config()
            .map_err(hearth_core::HearthError::Config)?;
        sanitize_keyless_cloud_draft_config(&mut cfg, self.secrets.as_ref())?;
        DraftRouter::from_config(
            &cfg,
            Arc::clone(&self.secrets),
            sqlite_network_log_sink(self.db.clone()),
        )
    }

    pub fn register_draft_request(
        &self,
        request_id: &str,
    ) -> Option<(tokio::sync::oneshot::Receiver<()>, DraftCancelGuard)> {
        self.draft_cancels.register(request_id)
    }

    pub fn cancel_draft_request(&self, request_id: &str) {
        self.draft_cancels.cancel(request_id);
    }

    pub fn wake_send_dispatcher(&self) {
        self.send_dispatcher_notify.notify_one();
    }

    pub fn set_allow_quit_with_queued(&self, allow: bool) {
        self.allow_quit_with_queued.store(allow, Ordering::SeqCst);
    }

    pub fn allow_quit_with_queued(&self) -> bool {
        self.allow_quit_with_queued.load(Ordering::SeqCst)
    }

    pub fn set_sync_scheduler_sender(
        &self,
        tx: tokio::sync::mpsc::Sender<crate::sync_scheduler::SyncTrigger>,
    ) {
        let mut guard = self
            .sync_scheduler_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(tx);
    }

    pub fn trigger_account_sync_nonblocking(&self, account_id: &str) {
        let guard = self
            .sync_scheduler_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(tx) = guard.as_ref() {
            let _ = tx.try_send(crate::sync_scheduler::SyncTrigger::Account(
                account_id.to_string(),
            ));
        }
    }

    pub fn read_config(&self) -> Result<AppConfig, String> {
        self.config
            .read()
            .map(|guard| guard.clone())
            .map_err(|_| "config lock poisoned".to_string())
    }

    pub fn update_config(&self, next: AppConfig) -> Result<AppConfig, String> {
        validate_config(&next).map_err(|e| e.to_string())?;
        save_config(&self.config_path, &next).map_err(|e| e.to_string())?;
        let mut guard = self
            .config
            .write()
            .map_err(|_| "config lock poisoned".to_string())?;
        *guard = next.clone();
        Ok(next)
    }
}

pub fn is_demo_mode_env() -> bool {
    std::env::var("HEARTH_DEMO_MODE")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false)
}

pub fn resolve_db_path() -> PathBuf {
    if let Some(path) = std::env::var_os("HEARTH_DB_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(dir) = resolve_local_data_dir() {
            return dir.join("hearth.db");
        }
        std::env::temp_dir()
            .join(APP_SUPPORT_DIR_NAME)
            .join("hearth.db")
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(dir) = resolve_app_data_dir() {
            return dir.join("hearth.db");
        }
        PathBuf::from(".")
            .join(APP_SUPPORT_DIR_NAME)
            .join("hearth.db")
    }
}

/// Resolves the database path for normal app startup, running the one-time Roaming -> Local
/// migration on Windows when `HEARTH_DB_PATH` is not explicitly overridden.
///
/// On macOS and other non-Windows platforms this is identical to `resolve_db_path()`.
pub fn resolve_db_path_for_startup() -> PathBuf {
    if let Some(path) = std::env::var_os("HEARTH_DB_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    #[cfg(target_os = "windows")]
    {
        resolve_windows_db_path_with_migration(resolve_app_data_dir(), resolve_local_data_dir())
    }
    #[cfg(not(target_os = "windows"))]
    {
        resolve_db_path()
    }
}

#[cfg(any(target_os = "windows", test))]
fn resolve_windows_db_path_with_migration(
    roaming_dir: Option<PathBuf>,
    local_dir: Option<PathBuf>,
) -> PathBuf {
    if let Some(local) = local_dir {
        if let Some(roaming) = roaming_dir {
            if let Err(err) = crate::data_migration::migrate_roaming_to_local(&roaming, &local) {
                tracing::warn!(
                    roaming_dir = %roaming.display(),
                    local_dir = %local.display(),
                    error = %err,
                    "Windows Roaming-to-Local database migration failed; will retry on next launch"
                );
                let roaming_db = roaming.join("hearth.db");
                let local_db = local.join("hearth.db");
                if roaming_db.exists() && !local_db.exists() {
                    return roaming_db;
                }
            }
        }
        return local.join("hearth.db");
    }
    std::env::temp_dir()
        .join(APP_SUPPORT_DIR_NAME)
        .join("hearth.db")
}

pub fn resolve_config_path() -> PathBuf {
    if let Some(path) = std::env::var_os("HEARTH_CONFIG_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(dir) = resolve_app_data_dir() {
            return dir.join(CONFIG_FILE_NAME);
        }
    }
    default_config_path().unwrap_or_else(|_| PathBuf::from(CONFIG_FILE_NAME))
}

/// Resolves Hearth Mail's per-user roaming / configuration directory:
/// - Windows: `%APPDATA%\Hearth Mail` (preferring non-empty `APPDATA`, falling back to
///   `dirs::config_dir()` and `%USERPROFILE%\AppData\Roaming`, NEVER `HOME/Library/Application Support`
///   and NEVER falling back to `.` when `HOME` is unset). Small settings (`config.toml`) live here.
/// - macOS: `~/Library/Application Support/Hearth Mail` (unchanged).
/// - Other OSes: OS config dir + `Hearth Mail`.
pub fn resolve_app_data_dir() -> Option<PathBuf> {
    resolve_app_data_dir_for_platform(
        cfg!(target_os = "windows"),
        cfg!(target_os = "macos"),
        std::env::var_os("APPDATA"),
        dirs::config_dir(),
        std::env::var_os("USERPROFILE"),
        std::env::var_os("HOME"),
    )
}

/// Resolves Hearth Mail's per-user machine-local application data directory (for `hearth.db`
/// and machine-local state):
/// - Windows: `%LOCALAPPDATA%\Hearth Mail` (preferring non-empty `LOCALAPPDATA`, falling back to
///   `dirs::data_local_dir()` / `FOLDERID_LocalAppData` and `%USERPROFILE%\AppData\Local`,
///   NEVER Roaming `%APPDATA%`, NEVER `HOME/Library/Application Support`, NEVER `.`).
/// - macOS: `~/Library/Application Support/Hearth Mail` (byte-for-byte unchanged).
/// - Other OSes: OS config dir + `Hearth Mail` (unchanged).
pub fn resolve_local_data_dir() -> Option<PathBuf> {
    resolve_local_data_dir_for_platform(
        cfg!(target_os = "windows"),
        cfg!(target_os = "macos"),
        std::env::var_os("LOCALAPPDATA"),
        dirs::data_local_dir(),
        dirs::config_dir(),
        std::env::var_os("USERPROFILE"),
        std::env::var_os("HOME"),
    )
}

fn non_empty_path(val: Option<std::ffi::OsString>) -> Option<PathBuf> {
    val.filter(|v| !v.is_empty() && v.to_str().is_none_or(|s| !s.trim().is_empty()))
        .map(PathBuf::from)
}

fn resolve_app_data_dir_for_platform(
    is_windows: bool,
    is_macos: bool,
    appdata: Option<std::ffi::OsString>,
    dirs_config: Option<PathBuf>,
    userprofile: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    if is_windows {
        if let Some(base) = non_empty_path(appdata) {
            return Some(base.join(APP_SUPPORT_DIR_NAME));
        }
        if let Some(base) = dirs_config {
            return Some(base.join(APP_SUPPORT_DIR_NAME));
        }
        if let Some(profile) = non_empty_path(userprofile) {
            return Some(
                profile
                    .join("AppData")
                    .join("Roaming")
                    .join(APP_SUPPORT_DIR_NAME),
            );
        }
        return None;
    }

    if is_macos {
        if let Some(h) = non_empty_path(home) {
            return Some(
                h.join("Library")
                    .join("Application Support")
                    .join(APP_SUPPORT_DIR_NAME),
            );
        }
        return dirs_config.map(|base| base.join(APP_SUPPORT_DIR_NAME));
    }

    dirs_config.map(|base| base.join(APP_SUPPORT_DIR_NAME))
}

fn resolve_local_data_dir_for_platform(
    is_windows: bool,
    is_macos: bool,
    local_appdata: Option<std::ffi::OsString>,
    dirs_data_local: Option<PathBuf>,
    dirs_config: Option<PathBuf>,
    userprofile: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    if is_windows {
        if let Some(base) = non_empty_path(local_appdata) {
            return Some(base.join(APP_SUPPORT_DIR_NAME));
        }
        if let Some(base) = dirs_data_local {
            return Some(base.join(APP_SUPPORT_DIR_NAME));
        }
        if let Some(profile) = non_empty_path(userprofile) {
            return Some(
                profile
                    .join("AppData")
                    .join("Local")
                    .join(APP_SUPPORT_DIR_NAME),
            );
        }
        return None;
    }

    if is_macos {
        if let Some(h) = non_empty_path(home) {
            return Some(
                h.join("Library")
                    .join("Application Support")
                    .join(APP_SUPPORT_DIR_NAME),
            );
        }
        return dirs_config.map(|base| base.join(APP_SUPPORT_DIR_NAME));
    }

    dirs_config.map(|base| base.join(APP_SUPPORT_DIR_NAME))
}

pub fn has_non_empty_secret(secrets: &dyn SecretStore, key: Option<&str>) -> bool {
    let Some(item) = key.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    secrets
        .get_secret(item)
        .ok()
        .flatten()
        .is_some_and(|val| !val.trim().is_empty())
}

pub fn classifier_profile_requires_missing_key(
    profile: &ClassifierProfile,
    secrets: &dyn SecretStore,
) -> bool {
    if profile.kind == ClassifierProfileKind::Off {
        return false;
    }
    let is_cloud = profile.kind == ClassifierProfileKind::Jev
        || classifier_profile_privacy_badge(profile)
            .map(|b| b.is_cloud)
            .unwrap_or(false);
    is_cloud && !has_non_empty_secret(secrets, profile.keychain_item.as_deref())
}

pub fn draft_profile_requires_missing_key(
    profile: &DraftProfile,
    secrets: &dyn SecretStore,
) -> bool {
    if profile.kind == DraftProfileKind::Off {
        return false;
    }
    let is_cloud = draft_profile_privacy_badge(profile)
        .map(|b| b.is_cloud)
        .unwrap_or(false);
    is_cloud && !has_non_empty_secret(secrets, profile.keychain_item.as_deref())
}

fn sanitize_keyless_cloud_classifier_config(cfg: &mut AppConfig, secrets: &dyn SecretStore) {
    let profiles = &cfg.classifier.profiles;
    cfg.classifier.fallback.retain(|pid| {
        profiles
            .get(pid)
            .is_some_and(|p| !classifier_profile_requires_missing_key(p, secrets))
    });

    let active_missing_key = cfg
        .classifier
        .profiles
        .get(&cfg.classifier.active)
        .is_some_and(|p| classifier_profile_requires_missing_key(p, secrets));
    if active_missing_key {
        if let Some(next_active) = cfg.classifier.fallback.first().cloned() {
            cfg.classifier.active = next_active;
            cfg.classifier.fallback.remove(0);
        } else {
            cfg.classifier
                .profiles
                .entry("off".to_string())
                .or_insert(ClassifierProfile {
                    kind: ClassifierProfileKind::Off,
                    base_url: None,
                    model: None,
                    keychain_item: None,
                });
            cfg.classifier.active = "off".to_string();
        }
    }
}

fn sanitize_keyless_cloud_draft_config(
    cfg: &mut AppConfig,
    secrets: &dyn SecretStore,
) -> hearth_core::Result<()> {
    let profiles = &cfg.drafting.profiles;
    cfg.drafting.fallback.retain(|pid| {
        profiles
            .get(pid)
            .is_some_and(|p| !draft_profile_requires_missing_key(p, secrets))
    });

    let active_missing_key = cfg
        .drafting
        .profiles
        .get(&cfg.drafting.active)
        .is_some_and(|p| draft_profile_requires_missing_key(p, secrets));
    if active_missing_key {
        if let Some(next_active) = cfg
            .drafting
            .fallback
            .iter()
            .position(|pid| {
                cfg.drafting
                    .profiles
                    .get(pid)
                    .is_some_and(|p| p.kind != DraftProfileKind::Off)
            })
            .map(|idx| cfg.drafting.fallback.remove(idx))
        {
            cfg.drafting.active = next_active;
        } else {
            return Err(hearth_core::HearthError::Config(
                "Cloud drafting is inactive until you enter your own API key.".to_string(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn windows_data_dir_resolves_to_appdata_hearth_mail_even_without_home() {
        let dir = resolve_app_data_dir_for_platform(
            true,
            false,
            Some(OsString::from(r"C:\Users\alex\AppData\Roaming")),
            None,
            None,
            None,
        )
        .expect("APPDATA resolves Windows data dir");
        assert_eq!(
            dir,
            PathBuf::from(r"C:\Users\alex\AppData\Roaming").join(APP_SUPPORT_DIR_NAME)
        );
        assert!(!dir.to_string_lossy().contains("Library"));
    }

    #[test]
    fn windows_data_dir_falls_back_to_dirs_config_then_userprofile_never_cwd_or_library() {
        let from_dirs = resolve_app_data_dir_for_platform(
            true,
            false,
            Some(OsString::new()),
            Some(PathBuf::from(r"C:\Users\alex\AppData\Roaming")),
            None,
            Some(OsString::from("/Users/should-ignore")),
        )
        .expect("dirs::config_dir fallback works");
        assert_eq!(
            from_dirs,
            PathBuf::from(r"C:\Users\alex\AppData\Roaming").join(APP_SUPPORT_DIR_NAME)
        );

        let from_profile = resolve_app_data_dir_for_platform(
            true,
            false,
            None,
            None,
            Some(OsString::from(r"C:\Users\alex")),
            Some(OsString::from("/Users/should-ignore")),
        )
        .expect("USERPROFILE fallback works");
        assert_eq!(
            from_profile,
            PathBuf::from(r"C:\Users\alex")
                .join("AppData")
                .join("Roaming")
                .join(APP_SUPPORT_DIR_NAME)
        );

        // When no Windows base dir exists, returns None rather than falling back to `.` or `HOME/Library/...`.
        let missing = resolve_app_data_dir_for_platform(
            true,
            false,
            None,
            None,
            None,
            Some(OsString::from("/Users/should-ignore")),
        );
        assert_eq!(missing, None);
    }

    #[test]
    fn macos_data_dir_preserves_library_application_support_hearth_mail() {
        let dir = resolve_app_data_dir_for_platform(
            false,
            true,
            Some(OsString::from(r"C:\ignored")),
            None,
            None,
            Some(OsString::from("/Users/alex")),
        )
        .expect("macOS resolves HOME/Library/Application Support/Hearth Mail");
        assert_eq!(
            dir,
            PathBuf::from("/Users/alex")
                .join("Library")
                .join("Application Support")
                .join(APP_SUPPORT_DIR_NAME)
        );
    }

    #[test]
    fn windows_local_data_dir_resolves_to_localappdata_hearth_mail_even_without_home() {
        let dir = resolve_local_data_dir_for_platform(
            true,
            false,
            Some(OsString::from(r"C:\Users\alex\AppData\Local")),
            None,
            Some(PathBuf::from(r"C:\Users\alex\AppData\Roaming")),
            None,
            None,
        )
        .expect("LOCALAPPDATA resolves Windows local data dir");
        assert_eq!(
            dir,
            PathBuf::from(r"C:\Users\alex\AppData\Local").join(APP_SUPPORT_DIR_NAME)
        );
        assert!(!dir.to_string_lossy().contains("Roaming"));
        assert!(!dir.to_string_lossy().contains("Library"));
    }

    #[test]
    fn windows_local_data_dir_falls_back_to_data_local_then_userprofile_never_roaming_or_cwd() {
        let from_dirs = resolve_local_data_dir_for_platform(
            true,
            false,
            Some(OsString::from("   ")),
            Some(PathBuf::from(r"C:\Users\alex\AppData\Local")),
            Some(PathBuf::from(r"C:\Users\alex\AppData\Roaming")),
            None,
            Some(OsString::from("/Users/should-ignore")),
        )
        .expect("dirs::data_local_dir fallback works");
        assert_eq!(
            from_dirs,
            PathBuf::from(r"C:\Users\alex\AppData\Local").join(APP_SUPPORT_DIR_NAME)
        );

        let from_profile = resolve_local_data_dir_for_platform(
            true,
            false,
            None,
            None,
            Some(PathBuf::from(r"C:\Users\alex\AppData\Roaming")),
            Some(OsString::from(r"C:\Users\alex")),
            Some(OsString::from("/Users/should-ignore")),
        )
        .expect("USERPROFILE AppData\\Local fallback works");
        assert_eq!(
            from_profile,
            PathBuf::from(r"C:\Users\alex")
                .join("AppData")
                .join("Local")
                .join(APP_SUPPORT_DIR_NAME)
        );

        // Must never fall back to Roaming config dir, `.`, or HOME/Library.
        let missing = resolve_local_data_dir_for_platform(
            true,
            false,
            None,
            None,
            Some(PathBuf::from(r"C:\Users\alex\AppData\Roaming")),
            None,
            Some(OsString::from("/Users/should-ignore")),
        );
        assert_eq!(missing, None);
    }

    #[test]
    fn macos_local_data_dir_stays_byte_for_byte_identical_to_app_data_dir() {
        let home = Some(OsString::from("/Users/alex"));
        let app_dir = resolve_app_data_dir_for_platform(
            false,
            true,
            Some(OsString::from(r"C:\ignored\Roaming")),
            Some(PathBuf::from("/Users/alex/Library/Application Support")),
            None,
            home.clone(),
        );
        let local_dir = resolve_local_data_dir_for_platform(
            false,
            true,
            Some(OsString::from(r"C:\ignored\Local")),
            Some(PathBuf::from("/Users/alex/Library/Application Support")),
            Some(PathBuf::from("/Users/alex/Library/Application Support")),
            None,
            home,
        );
        assert_eq!(local_dir, app_dir);
        assert_eq!(
            local_dir.expect("macOS local dir"),
            PathBuf::from("/Users/alex")
                .join("Library")
                .join("Application Support")
                .join(APP_SUPPORT_DIR_NAME)
        );
    }

    #[test]
    fn windows_startup_db_path_migrates_and_falls_back_to_roaming_on_migration_error() {
        let root = std::env::temp_dir().join(format!(
            "hearth-state-win-mig-{}",
            uuid::Uuid::new_v4()
        ));
        let roaming = root.join("Roaming").join(APP_SUPPORT_DIR_NAME);
        let local = root.join("Local").join(APP_SUPPORT_DIR_NAME);
        std::fs::create_dir_all(&roaming).unwrap();

        // Valid Roaming DB migrates cleanly to Local.
        let db = Database::open_file(&roaming.join("hearth.db")).unwrap();
        db.set_metadata("state_mig_key", "ok").unwrap();
        drop(db);

        let chosen = resolve_windows_db_path_with_migration(Some(roaming.clone()), Some(local.clone()));
        assert_eq!(chosen, local.join("hearth.db"));
        assert!(chosen.exists());
        assert!(!roaming.join("hearth.db").exists());

        // Corrupt Roaming DB with no Local DB fails migration safely and falls back to Roaming path
        // without deleting the source or opening an empty Local DB.
        let bad_root = std::env::temp_dir().join(format!(
            "hearth-state-win-mig-bad-{}",
            uuid::Uuid::new_v4()
        ));
        let bad_roaming = bad_root.join("Roaming").join(APP_SUPPORT_DIR_NAME);
        let bad_local = bad_root.join("Local").join(APP_SUPPORT_DIR_NAME);
        std::fs::create_dir_all(&bad_roaming).unwrap();
        std::fs::write(bad_roaming.join("hearth.db"), b"corrupt").unwrap();

        let fallback =
            resolve_windows_db_path_with_migration(Some(bad_roaming.clone()), Some(bad_local));
        assert_eq!(fallback, bad_roaming.join("hearth.db"));
        assert!(bad_roaming.join("hearth.db").exists());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&bad_root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_runtime_db_and_config_paths_stay_in_application_support() {
        let app_dir = resolve_app_data_dir().expect("macOS app data dir");
        let local_dir = resolve_local_data_dir().expect("macOS local data dir");
        assert_eq!(app_dir, local_dir);
        assert!(app_dir.ends_with(std::path::Path::new(
            "Library/Application Support/Hearth Mail"
        )));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_runtime_local_dir_is_distinct_from_roaming_and_uses_hearth_mail() {
        let roaming = resolve_app_data_dir().expect("Windows roaming dir");
        let local = resolve_local_data_dir().expect("Windows local dir");
        assert!(roaming.ends_with(APP_SUPPORT_DIR_NAME));
        assert!(local.ends_with(APP_SUPPORT_DIR_NAME));
        assert!(!local.to_string_lossy().contains("Application Support"));
        assert_ne!(roaming, local);
    }
}
