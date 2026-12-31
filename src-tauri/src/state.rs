use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use chrono::{DateTime, Utc};
use hearth_classify::{ClassifyResult, ClassifierRouter};
use hearth_core::config::CONFIG_FILE_NAME;
use hearth_core::{
    classifier_profile_privacy_badge, default_config_path, draft_profile_privacy_badge,
    load_or_default_config, needs_encryption_migration, open_or_migrate_encrypted_db_with_secrets,
    reset_encrypted_database_with_secrets, save_config, validate_config, Account, AppConfig,
    ClassifierProfile, ClassifierProfileKind, Database, DbOpenStatus, DbUnlockError, DraftProfile,
    DraftProfileKind, ImapAccountConfig, InMemorySecretStore, KeychainSecretStore, MailProvider,
    MailProviderKind, MigrationProgress, SecretStore, APP_SUPPORT_DIR_NAME,
    DB_ENCRYPTION_KEY_SECRET_KEY,
};
use hearth_draft::{sqlite_network_log_sink, DraftRouter};
use hearth_mail_gmail::{
    network::DatabaseNetworkLogSink as GmailDbNetworkLogSink, GmailConfig, GmailProvider,
    LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY,
};
use hearth_mail_imap::{ImapConfig, ImapProvider};
use hearth_mail_outlook::OutlookProvider;
use hearth_ops::{OpEngine, OpEventSink};
use serde::{Deserialize, Serialize};

use crate::events::{
    ResetEncryptedMailCacheResult, StorageLifecycleState, StorageStatus, StorageUnlockErrorReason,
};
use crate::fake_provider::FakeMailProvider;
use crate::send_helper::{
    MockSendHelperRegistration, OsSendHelperRegistration, SendHelperRegistration,
};
use crate::send_lock::{
    acquire_full_app_running_lock, write_scheduled_send_hint, OsFileLock, ScheduledSendHint,
};
use crate::storage;

const MAX_PRE_CANCELLED_DRAFT_IDS: usize = 64;

/// Internal `SecretStore` key storing non-secret account descriptors (ID, email, provider,
/// and non-secret IMAP host/port settings — never mail content or passwords) so that
/// user-confirmed encrypted cache recovery can immediately re-download mail without
/// requiring the user to sign in again.
pub const ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY: &str = "hearth.accounts.recovery_manifest";

/// Returns `true` for internal secret-store keys that must never be readable, writable, or
/// deletable via webview provider-secret IPC (`set_provider_secret` / `has_provider_secret` /
/// `delete_provider_secret`).
pub fn is_protected_internal_secret_key(item_key: &str) -> bool {
    let trimmed = item_key.trim();
    let lower = trimmed.to_ascii_lowercase();
    lower == DB_ENCRYPTION_KEY_SECRET_KEY
        || lower.starts_with("hearth.db.")
        || lower == ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY
        || lower.starts_with("hearth.accounts.")
        || lower == LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AccountRecoveryManifest {
    version: u32,
    accounts: Vec<RecoveredAccountEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecoveredAccountEntry {
    id: String,
    provider: MailProviderKind,
    email: String,
    display_name: Option<String>,
    avatar_url: Option<String>,
    created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    imap_config: Option<ImapAccountConfig>,
}

/// Maps `hearth_core::DbUnlockError` to the typed frontend `StorageUnlockErrorReason` and
/// optional non-secret diagnostic detail.
pub fn unlock_error_to_status(err: &DbUnlockError) -> StorageStatus {
    match err {
        DbUnlockError::KeyMissing => {
            StorageStatus::locked(StorageUnlockErrorReason::KeyMissing, None)
        }
        DbUnlockError::KeyStoreUnavailable(detail) => StorageStatus::locked(
            StorageUnlockErrorReason::KeyStoreUnavailable,
            Some(detail.clone()),
        ),
        DbUnlockError::WrongKey => {
            StorageStatus::locked(StorageUnlockErrorReason::WrongKey, None)
        }
        DbUnlockError::OpenFailed(detail) => {
            StorageStatus::locked(StorageUnlockErrorReason::WrongKey, Some(detail.clone()))
        }
        DbUnlockError::NewerSchemaVersion { found, supported } => StorageStatus::locked(
            StorageUnlockErrorReason::WrongKey,
            Some(format!(
                "Database schema version {found} is newer than supported version {supported}."
            )),
        ),
    }
}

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
    pub db_path: Option<PathBuf>,
    pub secrets: Arc<dyn SecretStore>,
    pub config_path: PathBuf,
    pub config: Arc<RwLock<AppConfig>>,
    pub demo_mode: bool,
    pub fake_provider: Arc<FakeMailProvider>,
    pub gmail_provider: Arc<GmailProvider>,
    pub imap_provider: Arc<ImapProvider>,
    pub outlook_provider: Arc<OutlookProvider>,
    provider_override: Option<Arc<dyn MailProvider>>,
    pub send_helper: Arc<dyn SendHelperRegistration>,
    full_app_lock: Arc<Mutex<Option<OsFileLock>>>,
    dispatcher_lock: Arc<Mutex<Option<OsFileLock>>>,
    sync_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    op_drain_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    rate_limited_until: Arc<Mutex<HashMap<String, DateTime<Utc>>>>,
    pub sync_retry: Arc<Mutex<crate::sync_retry::SyncRetryTracker>>,
    spam_synced_accounts: Arc<Mutex<HashSet<String>>>,
    sent_backfill_in_flight: Arc<Mutex<HashSet<String>>>,
    pub v4_reclassify_lock: Arc<tokio::sync::Mutex<()>>,
    pub v6_reclassify_lock: Arc<tokio::sync::Mutex<()>>,
    pub draft_cancels: DraftCancelRegistry,
    pub attachment_cancels: DraftCancelRegistry,
    pub send_dispatcher_notify: Arc<tokio::sync::Notify>,
    allow_quit_with_queued: Arc<AtomicBool>,
    sync_scheduler_tx: Arc<Mutex<Option<tokio::sync::mpsc::Sender<crate::sync_scheduler::SyncTrigger>>>>,
    storage_status: Arc<RwLock<StorageStatus>>,
    runtime_started: Arc<AtomicBool>,
    recovery_lock: Arc<tokio::sync::Mutex<()>>,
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
        Self::with_storage(
            db,
            None,
            secrets,
            config_path,
            demo_mode,
            StorageStatus::ready(false),
        )
    }

    fn with_storage(
        db: Database,
        db_path: Option<PathBuf>,
        secrets: Arc<dyn SecretStore>,
        config_path: PathBuf,
        demo_mode: bool,
        initial_storage_status: StorageStatus,
    ) -> hearth_core::Result<Self> {
        let initial_config = load_or_default_config(&config_path)?;
        let gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig::default(),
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

        let is_ready = initial_storage_status.status == StorageLifecycleState::Ready;
        let send_helper: Arc<dyn SendHelperRegistration> = if demo_mode || cfg!(test) {
            Arc::new(MockSendHelperRegistration::default())
        } else {
            Arc::new(OsSendHelperRegistration)
        };
        let state = Self {
            db,
            db_path,
            secrets,
            config_path,
            config: Arc::new(RwLock::new(initial_config)),
            demo_mode,
            fake_provider,
            gmail_provider,
            imap_provider,
            outlook_provider,
            provider_override: None,
            send_helper,
            full_app_lock: Arc::new(Mutex::new(None)),
            dispatcher_lock: Arc::new(Mutex::new(None)),
            sync_locks: Arc::new(Mutex::new(HashMap::new())),
            op_drain_locks: Arc::new(Mutex::new(HashMap::new())),
            rate_limited_until: Arc::new(Mutex::new(HashMap::new())),
            sync_retry: Arc::new(Mutex::new(crate::sync_retry::SyncRetryTracker::new())),
            spam_synced_accounts: Arc::new(Mutex::new(HashSet::new())),
            sent_backfill_in_flight: Arc::new(Mutex::new(HashSet::new())),
            v4_reclassify_lock: Arc::new(tokio::sync::Mutex::new(())),
            v6_reclassify_lock: Arc::new(tokio::sync::Mutex::new(())),
            draft_cancels: DraftCancelRegistry::default(),
            attachment_cancels: DraftCancelRegistry::default(),
            send_dispatcher_notify: Arc::new(tokio::sync::Notify::new()),
            allow_quit_with_queued: Arc::new(AtomicBool::new(false)),
            sync_scheduler_tx: Arc::new(Mutex::new(None)),
            storage_status: Arc::new(RwLock::new(initial_storage_status)),
            runtime_started: Arc::new(AtomicBool::new(false)),
            recovery_lock: Arc::new(tokio::sync::Mutex::new(())),
        };

        if is_ready {
            if demo_mode {
                state.seed_demo_if_empty()?;
            } else {
                crate::onboarding::migrate_legacy_byo_oauth_accounts(
                    &state.db,
                    state.secrets.as_ref(),
                );
            }
            let _ = storage::ensure_notification_baseline(&state.db, Utc::now());
            state.sync_account_recovery_manifest();
        }

        Ok(state)
    }

    pub fn from_env() -> hearth_core::Result<Self> {
        let demo_mode = is_demo_mode_env();
        let config_path = resolve_config_path();
        // Clean up any legacy or crash-orphaned plaintext attachment previews on startup.
        let _ = crate::attachments::clear_preview_cache();

        if demo_mode {
            let secrets: Arc<dyn SecretStore> = Arc::new(InMemorySecretStore::new());
            // In demo mode without an explicit HEARTH_DB_PATH override, stay strictly in memory
            // so demo runs never touch a user's real encrypted DB or real OS Keychain.
            let explicit_db_path = std::env::var_os("HEARTH_DB_PATH")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from);
            if let Some(db_path) = explicit_db_path {
                return Self::from_paths_and_secrets(db_path, secrets, config_path, true);
            }
            let db = Database::open_in_memory()?;
            return Self::with_storage(
                db,
                None,
                secrets,
                config_path,
                true,
                StorageStatus::ready(true),
            );
        }

        // Combined Windows first-launch sequence (#178 / PR #184 -> #186):
        // 1. `resolve_db_path_for_startup()` runs the one-time Windows Roaming -> LocalAppData
        //    plaintext DB move (no-op on macOS or once `.roaming-migration-v1.done` exists).
        // 2. `from_paths_and_secrets()` runs the SQLCipher encryption-at-rest startup/migration
        //    hook right after on the resolved LocalAppData DB path.
        let db_path = resolve_db_path_for_startup();
        let secrets = Self::default_keychain();
        Self::from_paths_and_secrets(db_path, secrets, config_path, false)
    }

    /// Initializes `AppState` for an explicit `db_path` and injectable `SecretStore`.
    ///
    /// Never crashes or panics when an encrypted DB cannot be unlocked; instead starts cleanly
    /// in `StorageLifecycleState::Locked` with a typed `StorageUnlockErrorReason` while leaving
    /// the on-disk DB file completely untouched.
    ///
    /// When `db_path` needs plaintext->SQLCipher migration (non-demo), starts in
    /// `StorageLifecycleState::Migrating` with an in-memory placeholder DB so the Tauri window
    /// can open immediately and render `"Securing your mail on this device…"` if migration takes
    /// longer than 1 second.
    pub fn from_paths_and_secrets(
        db_path: PathBuf,
        secrets: Arc<dyn SecretStore>,
        config_path: PathBuf,
        demo_mode: bool,
    ) -> hearth_core::Result<Self> {
        if demo_mode {
            let opened = match open_or_migrate_encrypted_db_with_secrets(
                &db_path,
                Arc::clone(&secrets),
                None,
            ) {
                Ok(res) => res,
                Err(DbUnlockError::KeyMissing | DbUnlockError::WrongKey) => {
                    // Synthetic demo DB on an explicit temp path with an ephemeral in-memory key store:
                    // recreate cleanly rather than locking demo mode.
                    reset_encrypted_database_with_secrets(&db_path, Arc::clone(&secrets))
                        .map_err(|e| hearth_core::HearthError::Config(e.to_string()))?
                }
                Err(err) => {
                    return Err(hearth_core::HearthError::Config(err.to_string()));
                }
            };
            let encrypted = !matches!(opened.status, DbOpenStatus::PlaintextFallback { .. });
            return Self::with_storage(
                opened.db,
                Some(db_path),
                secrets,
                config_path,
                true,
                StorageStatus::ready(encrypted),
            );
        }

        if needs_encryption_migration(&db_path) {
            let placeholder = Database::open_in_memory()?;
            return Self::with_storage(
                placeholder,
                Some(db_path),
                secrets,
                config_path,
                false,
                StorageStatus::migrating(false),
            );
        }

        match open_or_migrate_encrypted_db_with_secrets(&db_path, Arc::clone(&secrets), None) {
            Ok(opened) => {
                let encrypted = !matches!(opened.status, DbOpenStatus::PlaintextFallback { .. });
                Self::with_storage(
                    opened.db,
                    Some(db_path),
                    secrets,
                    config_path,
                    false,
                    StorageStatus::ready(encrypted),
                )
            }
            Err(unlock_err) => {
                tracing::warn!(
                    reason = unlock_err.reason_code(),
                    "Local encrypted mail database could not be unlocked; starting in recovery mode"
                );
                let placeholder = Database::open_in_memory()?;
                Self::with_storage(
                    placeholder,
                    Some(db_path),
                    secrets,
                    config_path,
                    false,
                    unlock_error_to_status(&unlock_err),
                )
            }
        }
    }

    pub fn storage_status(&self) -> StorageStatus {
        self.storage_status
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }

    pub fn set_storage_status(&self, next: StorageStatus) {
        let mut guard = self
            .storage_status
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = next;
    }

    /// Atomically flips `show_progress` to `true` iff storage is still `Migrating`, returning
    /// the updated status to emit. Returns `None` without modifying state if migration already
    /// finished (`Ready` or `Locked`), preventing any TOCTOU overwrite from the 1s timer.
    pub fn mark_migration_progress_visible(&self) -> Option<StorageStatus> {
        let mut guard = self
            .storage_status
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.status != StorageLifecycleState::Migrating {
            return None;
        }
        let next = StorageStatus::migrating(true);
        *guard = next.clone();
        Some(next)
    }

    pub fn is_storage_ready(&self) -> bool {
        self.storage_status().status == StorageLifecycleState::Ready
    }

    pub fn is_storage_locked(&self) -> bool {
        self.storage_status().status == StorageLifecycleState::Locked
    }

    pub fn is_storage_migrating(&self) -> bool {
        self.storage_status().status == StorageLifecycleState::Migrating
    }

    /// Guards DB-backed commands while storage is locked or migrating so nothing reads or writes
    /// the temporary placeholder handle.
    pub fn ensure_storage_ready(&self) -> Result<(), String> {
        match self.storage_status().status {
            StorageLifecycleState::Ready => Ok(()),
            StorageLifecycleState::Migrating => {
                Err("Mail storage is being secured on this device. Please wait a moment.".to_string())
            }
            StorageLifecycleState::Locked => {
                Err("Hearth can't unlock this device's mail cache.".to_string())
            }
        }
    }

    /// Returns `true` exactly once per `AppState` instance to guarantee background runtime
    /// workers (`SyncScheduler`, `SendDispatcher`, backfill tasks) are only spawned once.
    pub fn try_mark_runtime_started(&self) -> bool {
        self.runtime_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// Mirrors non-secret account metadata (+ IMAP host/port config) into `SecretStore` so
    /// user-confirmed recovery can recreate accounts and immediately re-download mail without
    /// requiring the user to sign in again.
    pub fn sync_account_recovery_manifest(&self) {
        if self.demo_mode || !self.is_storage_ready() {
            return;
        }
        let Ok(accounts) = self.db.list_accounts() else {
            return;
        };
        if accounts.is_empty() {
            let _ = self
                .secrets
                .delete_secret(ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY);
            return;
        }
        let imap_by_id: HashMap<String, ImapAccountConfig> = self
            .db
            .list_imap_account_configs()
            .unwrap_or_default()
            .into_iter()
            .map(|cfg| (cfg.account_id.clone(), cfg))
            .collect();
        let entries: Vec<RecoveredAccountEntry> = accounts
            .into_iter()
            .map(|acc| {
                let imap_config = imap_by_id.get(&acc.id).cloned().map(|mut cfg| {
                    cfg.reconnect_required = false;
                    cfg.reconnect_reason = None;
                    cfg.failed_auth_timestamps.clear();
                    cfg
                });
                RecoveredAccountEntry {
                    id: acc.id,
                    provider: acc.provider,
                    email: acc.email,
                    display_name: acc.display_name,
                    avatar_url: acc.avatar_url,
                    created_at: acc.created_at,
                    imap_config,
                }
            })
            .collect();
        let manifest = AccountRecoveryManifest {
            version: 1,
            accounts: entries,
        };
        if let Ok(json) = serde_json::to_string(&manifest) {
            let _ = self
                .secrets
                .set_secret(ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY, &json);
        }
    }

    /// Restores recorded account rows (and IMAP server configs) from `SecretStore` into a freshly
    /// recreated encrypted database so sync resumes without re-signing in.
    pub fn restore_accounts_from_recovery_manifest(&self) -> usize {
        if self.demo_mode {
            return 0;
        }
        let Ok(Some(raw)) = self
            .secrets
            .get_secret(ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY)
        else {
            return 0;
        };
        let Ok(manifest) = serde_json::from_str::<AccountRecoveryManifest>(&raw) else {
            return 0;
        };
        let now = Utc::now();
        let mut restored = 0usize;
        for entry in manifest.accounts {
            let account = Account {
                id: entry.id.clone(),
                provider: entry.provider,
                email: entry.email,
                display_name: entry.display_name,
                avatar_url: entry.avatar_url,
                sync_cursor: None,
                last_sync_at: None,
                created_at: entry.created_at,
                updated_at: now,
            };
            if storage::upsert_account(&self.db, &account).is_ok() {
                let _ = hearth_core::ensure_account_draft_sync_row(
                    &self.db,
                    &account.id,
                    account.provider,
                );
                if let Some(mut imap_cfg) = entry.imap_config {
                    imap_cfg.reconnect_required = false;
                    imap_cfg.reconnect_reason = None;
                    imap_cfg.failed_auth_timestamps.clear();
                    imap_cfg.updated_at = now;
                    let _ = self.db.upsert_imap_account_config(&imap_cfg);
                }
                restored += 1;
            }
        }
        restored
    }

    /// Executes a pending plaintext->encrypted migration, swaps the live DB handle into `self.db`,
    /// cleans up legacy plaintext preview cache files under `preview_cache_root`, and returns the
    /// final `StorageStatus`.
    pub async fn complete_pending_migration_at(
        &self,
        preview_cache_root: &Path,
        progress: Option<Arc<dyn Fn(MigrationProgress) + Send + Sync>>,
    ) -> StorageStatus {
        let _guard = self.recovery_lock.lock().await;
        if !self.is_storage_migrating() {
            return self.storage_status();
        }
        let Some(db_path) = self.db_path.clone() else {
            let status = StorageStatus::ready(false);
            self.set_storage_status(status.clone());
            return status;
        };
        let secrets = Arc::clone(&self.secrets);
        let open_res = tokio::task::spawn_blocking(move || {
            let cb = |p: MigrationProgress| {
                if let Some(ref f) = progress {
                    f(p);
                }
            };
            let progress_ref: Option<&dyn Fn(MigrationProgress)> =
                progress.as_ref().map(|_| &cb as &dyn Fn(MigrationProgress));
            open_or_migrate_encrypted_db_with_secrets(&db_path, secrets, progress_ref)
        })
        .await;

        let next_status = match open_res {
            Ok(Ok(opened)) => {
                let encrypted = !matches!(opened.status, DbOpenStatus::PlaintextFallback { .. });
                if let Err(err) = self.db.replace_connection(opened.db) {
                    tracing::error!(error = %err, "Failed swapping migrated database connection");
                    StorageStatus::locked(
                        StorageUnlockErrorReason::WrongKey,
                        Some(err.to_string()),
                    )
                } else {
                    crate::attachments::clear_memory_preview_cache();
                    let _ = crate::attachments::clear_preview_cache_at(preview_cache_root);
                    let _ = storage::ensure_notification_baseline(&self.db, Utc::now());
                    if !self.demo_mode {
                        crate::onboarding::migrate_legacy_byo_oauth_accounts(
                            &self.db,
                            self.secrets.as_ref(),
                        );
                    }
                    let status = StorageStatus::ready(encrypted);
                    self.set_storage_status(status.clone());
                    self.sync_account_recovery_manifest();
                    return status;
                }
            }
            Ok(Err(unlock_err)) => {
                tracing::warn!(
                    reason = unlock_err.reason_code(),
                    "Database encryption migration ended in locked state"
                );
                unlock_error_to_status(&unlock_err)
            }
            Err(join_err) => {
                tracing::error!(error = %join_err, "Database migration task failed");
                StorageStatus::locked(
                    StorageUnlockErrorReason::WrongKey,
                    Some("Migration worker interrupted.".to_string()),
                )
            }
        };

        self.set_storage_status(next_status.clone());
        next_status
    }

    /// Re-attempts opening the existing encrypted database without modifying it or generating a new key.
    pub async fn retry_unlock_at(&self, preview_cache_root: &Path) -> StorageStatus {
        let _guard = self.recovery_lock.lock().await;
        if !self.is_storage_locked() {
            return self.storage_status();
        }
        let Some(db_path) = self.db_path.clone() else {
            return self.storage_status();
        };
        let secrets = Arc::clone(&self.secrets);
        let open_res = tokio::task::spawn_blocking(move || {
            open_or_migrate_encrypted_db_with_secrets(&db_path, secrets, None)
        })
        .await;

        let next_status = match open_res {
            Ok(Ok(opened)) => {
                let encrypted = !matches!(opened.status, DbOpenStatus::PlaintextFallback { .. });
                if let Err(err) = self.db.replace_connection(opened.db) {
                    StorageStatus::locked(
                        StorageUnlockErrorReason::WrongKey,
                        Some(err.to_string()),
                    )
                } else {
                    crate::attachments::clear_memory_preview_cache();
                    let _ = crate::attachments::clear_preview_cache_at(preview_cache_root);
                    let _ = storage::ensure_notification_baseline(&self.db, Utc::now());
                    if !self.demo_mode {
                        crate::onboarding::migrate_legacy_byo_oauth_accounts(
                            &self.db,
                            self.secrets.as_ref(),
                        );
                    }
                    let status = StorageStatus::ready(encrypted);
                    self.set_storage_status(status.clone());
                    self.sync_account_recovery_manifest();
                    return status;
                }
            }
            Ok(Err(unlock_err)) => unlock_error_to_status(&unlock_err),
            Err(_) => StorageStatus::locked(
                StorageUnlockErrorReason::KeyStoreUnavailable,
                Some("Unlock retry task interrupted.".to_string()),
            ),
        };
        self.set_storage_status(next_status.clone());
        next_status
    }

    /// Explicit, user-confirmed recovery reset: wipes ONLY the local mail database (+ sidecars)
    /// and attachment preview cache, generates a new encryption key, recreates an encrypted DB,
    /// swaps `self.db` in place, and restores recorded accounts from `SecretStore` without
    /// deleting OAuth tokens or IMAP passwords.
    pub async fn reset_encrypted_mail_cache_at(
        &self,
        confirmed: bool,
        preview_cache_root: &Path,
    ) -> Result<ResetEncryptedMailCacheResult, String> {
        if !confirmed {
            return Err(
                "Explicit user confirmation is required before resetting the encrypted mail cache."
                    .to_string(),
            );
        }
        let _guard = self.recovery_lock.lock().await;
        if !self.is_storage_locked() {
            return Err(
                "Encrypted mail cache reset is only available when local storage is locked."
                    .to_string(),
            );
        }
        let Some(db_path) = self.db_path.clone() else {
            return Err("No file-backed mail database is configured for reset.".to_string());
        };
        let secrets = Arc::clone(&self.secrets);
        let opened = tokio::task::spawn_blocking(move || {
            reset_encrypted_database_with_secrets(&db_path, secrets)
        })
        .await
        .map_err(|_| "Encrypted cache reset worker interrupted.".to_string())?
        .map_err(|e| format!("Could not recreate encrypted mail database: {e}"))?;

        crate::attachments::clear_memory_preview_cache();
        let _ = crate::attachments::clear_preview_cache_at(preview_cache_root);

        self.db
            .replace_connection(opened.db)
            .map_err(|e| format!("Could not activate recovered mail database: {e}"))?;

        let restored_accounts = self.restore_accounts_from_recovery_manifest();
        let _ = storage::ensure_notification_baseline(&self.db, Utc::now());
        let status = StorageStatus::ready(true);
        self.set_storage_status(status.clone());
        self.sync_account_recovery_manifest();

        Ok(ResetEncryptedMailCacheResult {
            status,
            restored_accounts,
        })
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

    /// Replaces the OS background send helper manager (used in tests for deterministic assertions).
    pub fn with_send_helper(mut self, send_helper: Arc<dyn SendHelperRegistration>) -> Self {
        self.send_helper = send_helper;
        self
    }

    /// Replaces the Gmail provider (used in tests for mock-HTTP request inspection).
    #[cfg(test)]
    pub fn with_gmail_provider(mut self, gmail_provider: Arc<GmailProvider>) -> Self {
        self.gmail_provider = gmail_provider;
        self
    }

    /// Builds a minimal headless `AppState` for the `--background-send` helper process.
    ///
    /// - Wires Gmail, IMAP, and Outlook providers to the encrypted SQLCipher DB (recording all
    ///   network requests in the local `network_log`, AC 102).
    /// - Never seeds demo data, never touches OS Login Items / Task Scheduler, never starts sync
    ///   or AI pipelines.
    pub fn for_background_helper(
        db: Database,
        db_path: PathBuf,
        secrets: Arc<dyn SecretStore>,
        config_path: PathBuf,
        provider_override: Option<Arc<dyn MailProvider>>,
    ) -> hearth_core::Result<Self> {
        let initial_config = load_or_default_config(&config_path)?;
        let gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig::default(),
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

        Ok(Self {
            db,
            db_path: Some(db_path),
            secrets,
            config_path,
            config: Arc::new(RwLock::new(initial_config)),
            demo_mode: false,
            fake_provider,
            gmail_provider,
            imap_provider,
            outlook_provider,
            provider_override,
            send_helper: Arc::new(MockSendHelperRegistration::default()),
            full_app_lock: Arc::new(Mutex::new(None)),
            dispatcher_lock: Arc::new(Mutex::new(None)),
            sync_locks: Arc::new(Mutex::new(HashMap::new())),
            op_drain_locks: Arc::new(Mutex::new(HashMap::new())),
            rate_limited_until: Arc::new(Mutex::new(HashMap::new())),
            sync_retry: Arc::new(Mutex::new(crate::sync_retry::SyncRetryTracker::new())),
            spam_synced_accounts: Arc::new(Mutex::new(HashSet::new())),
            sent_backfill_in_flight: Arc::new(Mutex::new(HashSet::new())),
            v4_reclassify_lock: Arc::new(tokio::sync::Mutex::new(())),
            v6_reclassify_lock: Arc::new(tokio::sync::Mutex::new(())),
            draft_cancels: DraftCancelRegistry::default(),
            attachment_cancels: DraftCancelRegistry::default(),
            send_dispatcher_notify: Arc::new(tokio::sync::Notify::new()),
            allow_quit_with_queued: Arc::new(AtomicBool::new(false)),
            sync_scheduler_tx: Arc::new(Mutex::new(None)),
            storage_status: Arc::new(RwLock::new(StorageStatus::ready(true))),
            runtime_started: Arc::new(AtomicBool::new(false)),
            recovery_lock: Arc::new(tokio::sync::Mutex::new(())),
        })
    }

    /// Directory containing the SQLite database, lock files, and non-secret wake hint.
    pub fn lock_dir(&self) -> Option<PathBuf> {
        self.db_path
            .as_ref()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    }

    /// Acquires `send-dispatcher-app.lock` for the full app so headless `--background-send`
    /// launches immediately yield while Hearth Mail is open (AC 100).
    pub fn acquire_full_app_lock(&self) {
        if self.demo_mode {
            return;
        }
        let Some(lock_dir) = self.lock_dir() else {
            return;
        };
        if let Ok(Some(lock)) = acquire_full_app_running_lock(&lock_dir) {
            let mut guard = self
                .full_app_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(lock);
        }
    }

    /// Stores the active `send-dispatcher.lock` handle so clean quit can drop it deterministically.
    pub fn set_dispatcher_lock(&self, lock: Option<OsFileLock>) {
        let mut guard = self
            .dispatcher_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = lock;
    }

    /// Releases both `send-dispatcher.lock` and `send-dispatcher-app.lock`.
    pub fn release_send_locks(&self) {
        {
            let mut guard = self
                .dispatcher_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = None;
        }
        {
            let mut guard = self
                .full_app_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = None;
        }
    }

    /// Updates the non-secret `scheduled-send-hint.json` file alongside the DB.
    pub fn sync_scheduled_send_hint(&self) {
        if !self.is_storage_ready() {
            return;
        }
        let Some(lock_dir) = self.lock_dir() else {
            return;
        };
        let has_scheduled = hearth_core::count_active_scheduled_sends(&self.db).unwrap_or(0) > 0;
        let earliest_due_utc = hearth_core::earliest_upcoming_scheduled_due(&self.db)
            .ok()
            .flatten();
        let _ = write_scheduled_send_hint(
            &lock_dir,
            &ScheduledSendHint {
                has_scheduled,
                earliest_due_utc,
            },
        );
    }

    /// Returns `true` if a scheduled send is due within `window` from now.
    pub fn has_scheduled_send_due_within(&self, window: chrono::Duration) -> bool {
        if !self.is_storage_ready() {
            return false;
        }
        hearth_core::earliest_upcoming_scheduled_due(&self.db)
            .ok()
            .flatten()
            .is_some_and(|due| due <= Utc::now() + window)
    }

    /// Performs Phase 3 clean-quit handoff: updates the non-secret wake hint, releases both
    /// single-sender OS locks, and kicks the background helper on Windows when a scheduled
    /// message is due within 6 minutes (so "schedule for 2 min from now and immediately quit"
    /// still sends on time without waiting for the 5-minute Task Scheduler tick).
    pub fn prepare_clean_quit(&self) {
        self.sync_scheduled_send_hint();
        let helper_enabled = self
            .read_config()
            .map(|c| c.sending.background_send_helper_enabled)
            .unwrap_or(true);
        let should_kick = !self.demo_mode
            && helper_enabled
            && self.has_scheduled_send_due_within(chrono::Duration::minutes(6));
        self.release_send_locks();
        if should_kick {
            self.send_helper.kick_background_helper();
        }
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
            hearth_core::ensure_account_draft_sync_row(&self.db, &account.id, account.provider)?;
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

    pub fn has_provider_override(&self) -> bool {
        self.provider_override.is_some()
    }

    pub fn mail_provider_for(&self, kind: MailProviderKind) -> Arc<dyn MailProvider> {
        if let Some(ref provider) = self.provider_override {
            return Arc::clone(provider);
        }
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

    /// Returns `true` while `account_sync_lock` is currently held by an active sync task.
    pub fn is_account_sync_active(&self, account_id: &str) -> bool {
        let lock = {
            let guard = self
                .sync_locks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.get(account_id).cloned()
        };
        lock.is_some_and(|m| m.try_lock().is_err())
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
        let token_tx = tx.clone();
        self.gmail_provider.set_on_token_refreshed(Arc::new(move |account_id| {
            let _ = token_tx.try_send(crate::sync_scheduler::SyncTrigger::TokenRefreshed(
                account_id.to_string(),
            ));
        }));
        let mut guard = self
            .sync_scheduler_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(tx);
    }

    pub fn send_sync_trigger(&self, trigger: crate::sync_scheduler::SyncTrigger) -> bool {
        let guard = self
            .sync_scheduler_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .is_some_and(|tx| tx.try_send(trigger).is_ok())
    }

    pub fn trigger_account_sync_nonblocking(&self, account_id: &str) {
        let _ = self.send_sync_trigger(crate::sync_scheduler::SyncTrigger::Account(
            account_id.to_string(),
        ));
    }

    /// Returns the active future transient retry backoff deadline for `account_id`, if any.
    pub fn next_sync_retry_at(&self, account_id: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let guard = self
            .sync_retry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.next_retry_at(account_id, now)
    }

    /// Returns `true` when `account_id` is currently waiting for a transient retry backoff window.
    pub fn is_account_sync_backed_off(&self, account_id: &str, now: DateTime<Utc>) -> bool {
        self.next_sync_retry_at(account_id, now).is_some()
    }

    /// Builds a live [`crate::events::AccountSyncHealth`] snapshot for a single account.
    pub fn build_account_sync_health(
        &self,
        account: &Account,
        now: DateTime<Utc>,
    ) -> crate::events::AccountSyncHealth {
        let (reconnect_required, reconnect_reason) = if self.demo_mode {
            (false, None)
        } else {
            match account.provider {
                MailProviderKind::Gmail => self
                    .db
                    .get_account_reconnect_state(&account.id)
                    .ok()
                    .flatten()
                    .unwrap_or((false, None)),
                MailProviderKind::Imap => self
                    .db
                    .get_imap_account_config(&account.id)
                    .ok()
                    .flatten()
                    .map(|c| (c.reconnect_required, c.reconnect_reason))
                    .unwrap_or((false, None)),
                MailProviderKind::Outlook => (false, None),
            }
        };
        let pending_ops_count = self
            .op_engine(None)
            .count_unresolved_ops_by_account()
            .ok()
            .and_then(|mut map| map.remove(&account.id))
            .unwrap_or(0);
        let guard = self
            .sync_retry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.snapshot_account_health(
            account,
            reconnect_required,
            reconnect_reason,
            pending_ops_count,
            now,
        )
    }

    /// Builds live [`crate::events::AccountSyncHealth`] snapshots for every connected account.
    pub fn build_all_account_sync_health(
        &self,
        now: DateTime<Utc>,
    ) -> hearth_core::Result<Vec<crate::events::AccountSyncHealth>> {
        let accounts = self.db.list_accounts()?;
        let pending_by_account = self
            .op_engine(None)
            .count_unresolved_ops_by_account()
            .unwrap_or_default();
        let gmail_reconnects: HashMap<String, (bool, Option<String>)> = if self.demo_mode {
            HashMap::new()
        } else {
            self.db
                .list_account_reconnect_states()
                .unwrap_or_default()
                .into_iter()
                .collect()
        };
        let imap_configs: HashMap<String, ImapAccountConfig> = if self.demo_mode {
            HashMap::new()
        } else {
            self.db
                .list_imap_account_configs()
                .unwrap_or_default()
                .into_iter()
                .map(|c| (c.account_id.clone(), c))
                .collect()
        };
        let guard = self
            .sync_retry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(accounts
            .iter()
            .map(|account| {
                let (reconnect_required, reconnect_reason) = if self.demo_mode {
                    (false, None)
                } else {
                    match account.provider {
                        MailProviderKind::Gmail => gmail_reconnects
                            .get(&account.id)
                            .cloned()
                            .unwrap_or((false, None)),
                        MailProviderKind::Imap => imap_configs
                            .get(&account.id)
                            .map(|c| (c.reconnect_required, c.reconnect_reason.clone()))
                            .unwrap_or((false, None)),
                        MailProviderKind::Outlook => (false, None),
                    }
                };
                let pending_ops_count = pending_by_account.get(&account.id).copied().unwrap_or(0);
                guard.snapshot_account_health(
                    account,
                    reconnect_required,
                    reconnect_reason,
                    pending_ops_count,
                    now,
                )
            })
            .collect())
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
    let is_cloud = matches!(
        profile.kind,
        ClassifierProfileKind::Jev
            | ClassifierProfileKind::GeminiDecision
            | ClassifierProfileKind::OpenaiDecision
    ) || classifier_profile_privacy_badge(profile)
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
    fn protected_internal_secret_keys_are_blocked_from_provider_ipc() {
        assert!(is_protected_internal_secret_key(DB_ENCRYPTION_KEY_SECRET_KEY));
        assert!(is_protected_internal_secret_key("  HEARTH.DB.ENCRYPTION_KEY "));
        assert!(is_protected_internal_secret_key("hearth.db.anything"));
        assert!(is_protected_internal_secret_key(ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY));
        assert!(is_protected_internal_secret_key("hearth.accounts.meta"));

        assert!(!is_protected_internal_secret_key("hearth.jev"));
        assert!(!is_protected_internal_secret_key("hearth.openai"));
        assert!(!is_protected_internal_secret_key("hearth.gmail.acc-1.tokens"));
    }

    struct FailingSecretStore;

    impl SecretStore for FailingSecretStore {
        fn get_secret(&self, _item_key: &str) -> hearth_core::Result<Option<String>> {
            Err(hearth_core::HearthError::SecretStore(
                "OS credential store locked".to_string(),
            ))
        }

        fn set_secret(&self, _item_key: &str, _value: &str) -> hearth_core::Result<()> {
            Err(hearth_core::HearthError::SecretStore(
                "OS credential store locked".to_string(),
            ))
        }

        fn delete_secret(&self, _item_key: &str) -> hearth_core::Result<()> {
            Err(hearth_core::HearthError::SecretStore(
                "OS credential store locked".to_string(),
            ))
        }
    }

    #[tokio::test]
    async fn startup_handles_fresh_upgrade_locked_retry_and_confirmed_recovery_preserving_credentials() {
        let root = std::env::temp_dir().join(format!(
            "hearth-state-enc-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let db_path = root.join("hearth.db");
        let cfg_path = root.join("config.toml");
        let preview_dir = root.join("previews");

        // 1. Seed a legacy plaintext DB + legacy plaintext preview cache + OAuth/IMAP credentials.
        let now = Utc::now();
        {
            let plain_db = Database::open_file(&db_path).expect("seed plaintext db");
            storage::upsert_account(
                &plain_db,
                &Account {
                    id: "acc-gmail-1".to_string(),
                    provider: MailProviderKind::Gmail,
                    email: "alex@example.com".to_string(),
                    display_name: Some("Alex".to_string()),
                    avatar_url: None,
                    sync_cursor: Some("hist-123".to_string()),
                    last_sync_at: Some(now),
                    created_at: now,
                    updated_at: now,
                },
            )
            .unwrap();
            storage::upsert_account(
                &plain_db,
                &Account {
                    id: "acc-imap-1".to_string(),
                    provider: MailProviderKind::Imap,
                    email: "ops@example.com".to_string(),
                    display_name: Some("Ops".to_string()),
                    avatar_url: None,
                    sync_cursor: Some("1:99".to_string()),
                    last_sync_at: Some(now),
                    created_at: now,
                    updated_at: now,
                },
            )
            .unwrap();
            plain_db
                .upsert_imap_account_config(&ImapAccountConfig {
                    account_id: "acc-imap-1".to_string(),
                    preset: hearth_core::ImapPreset::Other,
                    imap_host: "imap.example.com".to_string(),
                    imap_port: 993,
                    imap_tls_mode: hearth_core::ImapTlsMode::Tls,
                    smtp_host: "smtp.example.com".to_string(),
                    smtp_port: 465,
                    smtp_tls_mode: hearth_core::ImapTlsMode::Tls,
                    username: "ops@example.com".to_string(),
                    reconnect_required: false,
                    reconnect_reason: None,
                    failed_auth_timestamps: vec![],
                    updated_at: now,
                })
                .unwrap();
        }
        std::fs::create_dir_all(preview_dir.join("legacy-item")).unwrap();
        std::fs::write(
            preview_dir.join("legacy-item").join("legacy.txt"),
            b"LEGACY-PLAINTEXT-PREVIEW",
        )
        .unwrap();

        let secrets = Arc::new(InMemorySecretStore::new());
        secrets
            .set_secret("hearth.gmail.acc-gmail-1.tokens", r#"{"access_token":"synthetic-tok"}"#)
            .unwrap();
        secrets
            .set_secret(
                &hearth_core::imap_password_secret_key("acc-imap-1"),
                "synthetic-app-pw",
            )
            .unwrap();

        // 2. Startup detects plaintext DB -> enters Migrating state cleanly without blocking.
        let migrating_state = AppState::from_paths_and_secrets(
            db_path.clone(),
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            cfg_path.clone(),
            false,
        )
        .expect("startup enters migrating state");
        assert!(migrating_state.is_storage_migrating());
        assert!(migrating_state.ensure_storage_ready().is_err());

        // Reset MUST be rejected while migrating, leaving the plaintext DB intact.
        let migrating_reset_err = migrating_state
            .reset_encrypted_mail_cache_at(true, &preview_dir)
            .await
            .expect_err("reset must be rejected while migrating");
        assert!(migrating_reset_err.contains("locked"));
        assert!(migrating_state.is_storage_migrating());

        // Atomic progress visibility flips show_progress while Migrating.
        let visible = migrating_state
            .mark_migration_progress_visible()
            .expect("progress becomes visible while migrating");
        assert_eq!(visible.status, StorageLifecycleState::Migrating);
        assert!(visible.show_progress);

        // 3. Complete migration -> encrypted DB swapped in, legacy preview cache deleted, manifest saved.
        let status = migrating_state
            .complete_pending_migration_at(&preview_dir, None)
            .await;
        assert_eq!(status.status, StorageLifecycleState::Ready);
        assert!(status.encrypted);
        assert!(!preview_dir.exists(), "legacy plaintext preview cache must be removed");
        assert_eq!(migrating_state.db.list_accounts().unwrap().len(), 2);
        assert!(secrets
            .get_secret(ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY)
            .unwrap()
            .is_some());

        // Late 1s timer tick after Ready MUST be a no-op (never reverts Ready back to Migrating).
        assert_eq!(migrating_state.mark_migration_progress_visible(), None);
        assert!(migrating_state.is_storage_ready());

        // Reset MUST be rejected on a healthy Ready DB even with confirmed=true, leaving DB untouched.
        let ready_db_bytes = std::fs::read(&db_path).unwrap();
        let ready_reset_err = migrating_state
            .reset_encrypted_mail_cache_at(true, &preview_dir)
            .await
            .expect_err("reset must be rejected when storage is ready");
        assert!(ready_reset_err.contains("locked"));
        assert!(migrating_state.is_storage_ready());
        assert_eq!(migrating_state.db.list_accounts().unwrap().len(), 2);
        assert_eq!(std::fs::read(&db_path).unwrap(), ready_db_bytes);
        drop(migrating_state);

        // 4. Simulate KeyStoreUnavailable -> starts cleanly in Locked state without crashing or touching DB.
        let db_bytes_before = std::fs::read(&db_path).unwrap();
        let store_err_state = AppState::from_paths_and_secrets(
            db_path.clone(),
            Arc::new(FailingSecretStore),
            cfg_path.clone(),
            false,
        )
        .expect("key store error must not crash startup");
        assert!(store_err_state.is_storage_locked());
        assert_eq!(
            store_err_state.storage_status().unlock_error_reason,
            Some(StorageUnlockErrorReason::KeyStoreUnavailable)
        );
        assert!(store_err_state.ensure_storage_ready().is_err());
        assert_eq!(std::fs::read(&db_path).unwrap(), db_bytes_before);
        drop(store_err_state);

        // 5. Simulate KeyMissing (delete DB key only; keep account credentials + manifest intact).
        let saved_key = secrets
            .get_secret(DB_ENCRYPTION_KEY_SECRET_KEY)
            .unwrap()
            .expect("db key stored");
        secrets.delete_secret(DB_ENCRYPTION_KEY_SECRET_KEY).unwrap();

        let locked_state = AppState::from_paths_and_secrets(
            db_path.clone(),
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            cfg_path.clone(),
            false,
        )
        .expect("missing key must not crash startup");
        assert!(locked_state.is_storage_locked());
        assert_eq!(
            locked_state.storage_status().unlock_error_reason,
            Some(StorageUnlockErrorReason::KeyMissing)
        );
        assert_eq!(std::fs::read(&db_path).unwrap(), db_bytes_before);
        assert!(
            secrets
                .get_secret(DB_ENCRYPTION_KEY_SECRET_KEY)
                .unwrap()
                .is_none(),
            "must never generate a new key while encrypted DB exists"
        );

        // Unconfirmed reset MUST be rejected without touching DB or generating key.
        let unconfirmed_err = locked_state
            .reset_encrypted_mail_cache_at(false, &preview_dir)
            .await
            .expect_err("unconfirmed reset must fail");
        assert!(unconfirmed_err.contains("confirmation"));
        assert!(locked_state.is_storage_locked());
        assert_eq!(std::fs::read(&db_path).unwrap(), db_bytes_before);

        // Retry unlock while key is restored succeeds without wiping DB.
        secrets
            .set_secret(DB_ENCRYPTION_KEY_SECRET_KEY, &saved_key)
            .unwrap();
        let retried = locked_state.retry_unlock_at(&preview_dir).await;
        assert_eq!(retried.status, StorageLifecycleState::Ready);
        assert!(retried.encrypted);
        assert_eq!(locked_state.db.list_accounts().unwrap().len(), 2);
        drop(locked_state);

        // 6. Simulate WrongKey + user-confirmed recovery wipe.
        secrets
            .set_secret(DB_ENCRYPTION_KEY_SECRET_KEY, &"11".repeat(32))
            .unwrap();
        std::fs::create_dir_all(preview_dir.join("stale")).unwrap();
        std::fs::write(preview_dir.join("stale").join("a.pdf"), b"PLAINTEXT").unwrap();

        let wrong_key_state = AppState::from_paths_and_secrets(
            db_path.clone(),
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            cfg_path.clone(),
            false,
        )
        .expect("wrong key must not crash startup");
        assert!(wrong_key_state.is_storage_locked());
        assert_eq!(
            wrong_key_state.storage_status().unlock_error_reason,
            Some(StorageUnlockErrorReason::WrongKey)
        );

        let reset = wrong_key_state
            .reset_encrypted_mail_cache_at(true, &preview_dir)
            .await
            .expect("confirmed recovery reset succeeds");
        assert_eq!(reset.status.status, StorageLifecycleState::Ready);
        assert!(reset.status.encrypted);
        assert_eq!(reset.restored_accounts, 2);
        assert!(!preview_dir.exists(), "preview cache wiped on recovery");

        // Accounts + IMAP configs are restored with sync_cursor cleared for fresh re-download,
        // and OAuth tokens + IMAP passwords remain completely untouched in SecretStore!
        let restored = wrong_key_state.db.list_accounts().unwrap();
        assert_eq!(restored.len(), 2);
        assert!(restored.iter().all(|a| a.sync_cursor.is_none()));
        assert!(wrong_key_state
            .db
            .get_imap_account_config("acc-imap-1")
            .unwrap()
            .is_some());
        assert_eq!(
            secrets
                .get_secret("hearth.gmail.acc-gmail-1.tokens")
                .unwrap()
                .as_deref(),
            Some(r#"{"access_token":"synthetic-tok"}"#)
        );
        assert_eq!(
            secrets
                .get_secret(&hearth_core::imap_password_secret_key("acc-imap-1"))
                .unwrap()
                .as_deref(),
            Some("synthetic-app-pw")
        );

        drop(wrong_key_state);
        let _ = std::fs::remove_dir_all(&root);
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

    fn seed_plaintext_roaming_mailbox(db_path: &Path, marker_text: &str) {
        let now = Utc::now();
        let db = Database::open_file(db_path).expect("open plaintext roaming db");
        storage::upsert_account(
            &db,
            &Account {
                id: "acc-win-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "alex@example.com".to_string(),
                display_name: Some("Alex".to_string()),
                avatar_url: None,
                sync_cursor: Some("cursor-win-1".to_string()),
                last_sync_at: Some(now),
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        storage::upsert_fetched_threads(
            &db,
            &[hearth_core::FetchedThread {
                thread: hearth_core::Thread {
                    id: "thr-win-1".to_string(),
                    account_id: "acc-win-1".to_string(),
                    provider_thread_id: "g-thr-win-1".to_string(),
                    subject: format!("Synthetic Roaming Subject {marker_text}"),
                    snippet: format!("Synthetic snippet {marker_text}"),
                    participants: vec![hearth_core::EmailAddress {
                        name: Some("Sender".to_string()),
                        email: "sender@example.com".to_string(),
                    }],
                    category_id: Some("cat-primary".to_string()),
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    is_unread: true,
                    is_starred: false,
                    is_archived: false,
                    is_trashed: false,
                    snoozed_until: None,
                    last_message_at: now,
                    message_count: 1,
                    label_ids: vec!["INBOX".to_string()],
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    decision_signals: None,
                    created_at: now,
                    updated_at: now,
                },
                messages: vec![hearth_core::Message {
                    id: "msg-win-1".to_string(),
                    thread_id: "thr-win-1".to_string(),
                    account_id: "acc-win-1".to_string(),
                    provider_message_id: "g-msg-win-1".to_string(),
                    from_addr: hearth_core::EmailAddress {
                        name: Some("Sender".to_string()),
                        email: "sender@example.com".to_string(),
                    },
                    to_addrs: vec![hearth_core::EmailAddress {
                        name: Some("Alex".to_string()),
                        email: "alex@example.com".to_string(),
                    }],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: format!("Synthetic Roaming Subject {marker_text}"),
                    snippet: format!("Synthetic snippet {marker_text}"),
                    body_text: Some(format!("Confidential synthetic body {marker_text}")),
                    body_html: None,
                    sent_at: now,
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec!["INBOX".to_string()],
                    created_at: now,
                }],
                labels: vec![],
            }],
            &[],
        )
        .unwrap();
        db.set_metadata("combined_win_test", marker_text).unwrap();
    }

    #[tokio::test]
    async fn windows_combined_roaming_to_local_to_encrypted_first_launch() {
        let root = std::env::temp_dir().join(format!(
            "hearth-win-combined-{}",
            uuid::Uuid::new_v4()
        ));
        let roaming = root.join("Roaming").join(APP_SUPPORT_DIR_NAME);
        let local = root.join("Local").join(APP_SUPPORT_DIR_NAME);
        let preview_dir = root.join("previews");
        std::fs::create_dir_all(&roaming).unwrap();
        std::fs::create_dir_all(preview_dir.join("legacy")).unwrap();
        std::fs::write(preview_dir.join("legacy").join("old.pdf"), b"LEGACY-PLAINTEXT").unwrap();

        let cfg_path = roaming.join(CONFIG_FILE_NAME);
        std::fs::write(&cfg_path, "[layout]\ntheme = \"dark\"\n").unwrap();
        let roaming_db = roaming.join("hearth.db");
        let sentinel = "WIN-COMBINED-SENTINEL-84192";
        seed_plaintext_roaming_mailbox(&roaming_db, sentinel);

        let secrets = Arc::new(InMemorySecretStore::new());
        secrets
            .set_secret("hearth.gmail.acc-win-1.tokens", r#"{"access_token":"synthetic-win"}"#)
            .unwrap();

        // Step 1 (PR #184): Roaming plaintext -> LocalAppData plaintext.
        let resolved_db =
            resolve_windows_db_path_with_migration(Some(roaming.clone()), Some(local.clone()));
        assert_eq!(resolved_db, local.join("hearth.db"));
        assert!(resolved_db.exists());
        assert!(!roaming_db.exists());
        assert!(local
            .join(crate::data_migration::MIGRATION_MARKER_FILE_NAME)
            .exists());
        assert!(cfg_path.exists(), "config.toml must remain in Roaming");

        // Step 2 (PR #186): LocalAppData plaintext -> LocalAppData SQLCipher encrypted.
        let state = AppState::from_paths_and_secrets(
            resolved_db.clone(),
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            cfg_path.clone(),
            false,
        )
        .expect("startup enters migrating state for moved Local DB");
        assert!(state.is_storage_migrating());

        let final_status = state
            .complete_pending_migration_at(&preview_dir, None)
            .await;
        assert_eq!(final_status.status, StorageLifecycleState::Ready);
        assert!(final_status.encrypted);
        assert!(!preview_dir.exists(), "legacy preview cache must be removed");
        assert_eq!(state.db.list_accounts().unwrap().len(), 1);
        let fetched = storage::get_fetched_thread(&state.db, "thr-win-1").unwrap();
        assert!(fetched.messages[0]
            .body_text
            .as_deref()
            .unwrap()
            .contains(sentinel));
        assert_eq!(
            state.db.get_metadata("combined_win_test").unwrap().as_deref(),
            Some(sentinel)
        );
        drop(state);

        // Verify Local DB on disk is encrypted and contains zero plaintext bytes of the sentinel.
        assert_eq!(
            hearth_core::inspect_db_file(&resolved_db).unwrap(),
            hearth_core::DbFileState::Encrypted
        );
        for entry in std::fs::read_dir(&local).unwrap().flatten() {
            if entry.path().is_file() {
                let bytes = std::fs::read(entry.path()).unwrap();
                assert!(
                    !bytes.windows(sentinel.len()).any(|w| w == sentinel.as_bytes()),
                    "plaintext sentinel leaked in {}",
                    entry.path().display()
                );
            }
        }

        // Subsequent relaunch: Roaming move is a fast no-op and Local encrypted DB opens immediately.
        let relaunch_db =
            resolve_windows_db_path_with_migration(Some(roaming.clone()), Some(local.clone()));
        assert_eq!(relaunch_db, local.join("hearth.db"));
        let relaunched = AppState::from_paths_and_secrets(
            relaunch_db,
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            cfg_path,
            false,
        )
        .expect("relaunch opens Local encrypted DB");
        assert!(relaunched.is_storage_ready());
        assert!(relaunched.storage_status().encrypted);
        assert_eq!(relaunched.db.list_accounts().unwrap().len(), 1);
        assert_eq!(
            relaunched
                .db
                .get_metadata("combined_win_test")
                .unwrap()
                .as_deref(),
            Some(sentinel)
        );
        drop(relaunched);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn windows_combined_migration_resumes_cleanly_after_simulated_kills() {
        // Scenario A: Kill after Roaming->Local move completes, before encryption starts.
        // Scenario B: Kill mid-encryption (stale `hearth.db.enc` left on disk) after Roaming->Local move.
        // Scenario C: Lingering Roaming DB left behind (e.g. AV lock) after Local DB is marked & encrypted.
        for scenario in ["kill_between_move_and_encrypt", "kill_mid_encrypt", "lingering_roaming_after_encrypt"] {
            let root = std::env::temp_dir().join(format!(
                "hearth-win-kill-{scenario}-{}",
                uuid::Uuid::new_v4()
            ));
            let roaming = root.join("Roaming").join(APP_SUPPORT_DIR_NAME);
            let local = root.join("Local").join(APP_SUPPORT_DIR_NAME);
            let preview_dir = root.join("previews");
            std::fs::create_dir_all(&roaming).unwrap();
            let cfg_path = roaming.join(CONFIG_FILE_NAME);
            let roaming_db = roaming.join("hearth.db");
            let sentinel = format!("SENTINEL-{scenario}");
            seed_plaintext_roaming_mailbox(&roaming_db, &sentinel);

            let secrets = Arc::new(InMemorySecretStore::new());

            // Launch 1 runs Roaming -> Local move.
            let moved_path =
                resolve_windows_db_path_with_migration(Some(roaming.clone()), Some(local.clone()));
            assert_eq!(moved_path, local.join("hearth.db"));
            assert!(!roaming_db.exists());

            if scenario == "kill_mid_encrypt" {
                // Simulate SIGKILL mid-sqlcipher_export leaving a truncated staging file.
                let staging = hearth_core::staging_path(&moved_path);
                std::fs::write(&staging, b"partial-corrupt-staging-bytes").unwrap();
            } else if scenario == "lingering_roaming_after_encrypt" {
                // Finish encryption on Launch 1, then simulate a lingering Roaming copy left by AV lock.
                let s1 = AppState::from_paths_and_secrets(
                    moved_path.clone(),
                    Arc::clone(&secrets) as Arc<dyn SecretStore>,
                    cfg_path.clone(),
                    false,
                )
                .unwrap();
                let st = s1.complete_pending_migration_at(&preview_dir, None).await;
                assert_eq!(st.status, StorageLifecycleState::Ready);
                assert!(st.encrypted);
                drop(s1);
                seed_plaintext_roaming_mailbox(&roaming_db, "STALE-ROAMING-SHOULD-BE-CLEANED");
            }

            // Relaunch after simulated kill: Roaming move must NOT clobber Local DB.
            let relaunch_path =
                resolve_windows_db_path_with_migration(Some(roaming.clone()), Some(local.clone()));
            assert_eq!(relaunch_path, local.join("hearth.db"));
            assert!(
                !roaming_db.exists(),
                "scenario {scenario}: Roaming DB must be cleaned up when marker + Local DB exist"
            );

            let state = AppState::from_paths_and_secrets(
                relaunch_path.clone(),
                Arc::clone(&secrets) as Arc<dyn SecretStore>,
                cfg_path,
                false,
            )
            .expect("relaunch succeeds");
            if state.is_storage_migrating() {
                let st = state.complete_pending_migration_at(&preview_dir, None).await;
                assert_eq!(st.status, StorageLifecycleState::Ready);
                assert!(st.encrypted);
            }
            assert!(state.is_storage_ready());
            assert!(state.storage_status().encrypted);
            assert_eq!(state.db.list_accounts().unwrap().len(), 1);
            assert_eq!(
                state
                    .db
                    .get_metadata("combined_win_test")
                    .unwrap()
                    .as_deref(),
                Some(sentinel.as_str()),
                "scenario {scenario}: original migrated data must be preserved with zero data loss"
            );
            drop(state);

            assert_eq!(
                hearth_core::inspect_db_file(&relaunch_path).unwrap(),
                hearth_core::DbFileState::Encrypted
            );
            assert!(!hearth_core::staging_path(&relaunch_path).exists());

            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn windows_roaming_migration_guards_already_encrypted_roaming_db_without_clobbering() {
        let root = std::env::temp_dir().join(format!(
            "hearth-win-enc-roaming-{}",
            uuid::Uuid::new_v4()
        ));
        let roaming = root.join("Roaming").join(APP_SUPPORT_DIR_NAME);
        let local = root.join("Local").join(APP_SUPPORT_DIR_NAME);
        std::fs::create_dir_all(&roaming).unwrap();
        let cfg_path = roaming.join(CONFIG_FILE_NAME);
        let roaming_db = roaming.join("hearth.db");

        // Create an already-encrypted SQLCipher DB directly in Roaming.
        let secrets = Arc::new(InMemorySecretStore::new());
        {
            let opened = open_or_migrate_encrypted_db_with_secrets(
                &roaming_db,
                Arc::clone(&secrets) as Arc<dyn SecretStore>,
                None,
            )
            .expect("create encrypted roaming db");
            opened
                .db
                .set_metadata("roaming_enc_guard", "intact")
                .unwrap();
        }
        let roaming_bytes_before = std::fs::read(&roaming_db).unwrap();

        // Roaming-to-Local must refuse unkeyed VACUUM INTO, preserve Roaming byte-for-byte,
        // and fall back to opening Roaming directly with SQLCipher.
        let chosen =
            resolve_windows_db_path_with_migration(Some(roaming.clone()), Some(local.clone()));
        assert_eq!(chosen, roaming_db);
        assert_eq!(std::fs::read(&roaming_db).unwrap(), roaming_bytes_before);
        assert!(!local.join("hearth.db").exists());

        let state = AppState::from_paths_and_secrets(
            chosen,
            Arc::clone(&secrets) as Arc<dyn SecretStore>,
            cfg_path,
            false,
        )
        .expect("encrypted roaming DB opens cleanly with SQLCipher");
        assert!(state.is_storage_ready());
        assert!(state.storage_status().encrypted);
        assert_eq!(
            state.db.get_metadata("roaming_enc_guard").unwrap().as_deref(),
            Some("intact")
        );
        drop(state);

        let _ = std::fs::remove_dir_all(&root);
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
