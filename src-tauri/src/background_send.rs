//! Headless `--background-send` helper runtime (ACs 66, 67, 97–104, 107).
//!
//! Runs inside the same signed Hearth Mail executable with zero windows, zero Dock icon,
//! zero tray icon, zero AI, and zero sync scheduler. Coordinates with the full app via
//! [`crate::send_lock`] (`send-dispatcher-app.lock` + `send-dispatcher.lock`), unlocks the
//! SQLCipher database strictly via the OS credential store (refusing newer schema versions
//! per AC 107 and never creating or decrypting a plaintext DB per AC 101), dispatches only
//! scheduled user-confirmed rows (AC 102), posts notifications (AC 104), and exits when idle.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, Utc};
use hearth_core::{
    claim_due_send_ex, count_active_scheduled_sends, earliest_upcoming_scheduled_due,
    list_due_queued_one_per_account_ex, list_unknown_sends, load_or_default_config,
    open_encrypted_db_for_background_helper_with_secrets, reconcile_sending_on_launch,
    sweep_startup_orphans, ClaimDueSendOutcome, DbUnlockError, MailProvider, SecretStore,
    SendQueueStatus,
};

use crate::commands::NoopEventSink;
use crate::notifications::{
    build_helper_credential_store_notification, build_scheduled_failed_notification,
    build_scheduled_missed_notification, build_scheduled_sent_notification,
    deliver_scheduled_notification, ScheduledNotificationSpec,
};
use crate::send_dispatcher::{dispatch_claimed_row, resolve_unknown_send_row};
use crate::send_helper::BACKGROUND_SEND_ARG;
use crate::send_lock::{
    is_full_app_running, read_scheduled_send_hint, should_helper_fast_exit_from_hint,
    try_acquire_helper_dispatcher_lock, write_scheduled_send_hint, ScheduledSendHint,
};
use crate::state::{resolve_config_path, resolve_db_path, AppState};

/// Dwell window on macOS (LaunchAgent `StartInterval = 60` + 5s overlap).
pub const MACOS_HELPER_DWELL_SECS: i64 = 65;
/// Dwell window on Windows (Task Scheduler 5-minute repeat + 60s overlap).
pub const WINDOWS_HELPER_DWELL_SECS: i64 = 360;
/// Non-secret rate-limit stamp file for locked-credential-store alerts (max 1 alert per 30 min).
const CRED_STORE_ALERT_STAMP_FILE: &str = "send-helper-cred-alert.ts";
const CRED_STORE_ALERT_COOLDOWN_SECS: i64 = 30 * 60;
const DWELL_POLL_INTERVAL_MS: u64 = 200;
const MAX_HELPER_ROWS_PER_PASS: usize = 64;

/// Returns `true` when `args` (skipping `args[0]`) request headless `--background-send` mode.
pub fn args_request_background_send(args: &[String]) -> bool {
    args.iter().skip(1).any(|arg| arg == BACKGROUND_SEND_ARG)
}

/// Returns `true` when the current process was started with `--background-send`.
pub fn is_background_send_requested() -> bool {
    std::env::args()
        .skip(1)
        .any(|arg| arg == BACKGROUND_SEND_ARG)
}

/// Returns the platform-appropriate dwell window for the headless helper.
pub fn default_helper_dwell_window() -> Duration {
    #[cfg(target_os = "windows")]
    {
        Duration::seconds(WINDOWS_HELPER_DWELL_SECS)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Duration::seconds(MACOS_HELPER_DWELL_SECS)
    }
}

/// Injectable notification sink for [`run_background_send_with_deps`].
pub trait BackgroundSendNotifier: Send + Sync {
    fn notify(&self, spec: &ScheduledNotificationSpec);
}

/// Production OS notification sink (waits synchronously up to 2s on macOS XPC so short-lived
/// helper processes do not exit before `usernoted` accepts the notification).
#[derive(Debug, Default)]
pub struct OsBackgroundSendNotifier;

impl BackgroundSendNotifier for OsBackgroundSendNotifier {
    fn notify(&self, spec: &ScheduledNotificationSpec) {
        let _ = deliver_scheduled_notification(spec, true);
    }
}

/// Deterministic outcome returned by [`run_background_send_with_deps`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackgroundSendRunOutcome {
    DisabledByConfig,
    SkippedFullAppRunning,
    SkippedLockBusy,
    FastExitedByHint,
    NoDatabase,
    ExitedNewerSchema {
        found: i64,
        supported: i64,
    },
    CredentialStoreUnavailable,
    Completed {
        sent: usize,
        failed: usize,
        missed: usize,
        yielded_to_full_app: bool,
    },
}

fn should_post_cred_store_alert(lock_dir: &Path, now: DateTime<Utc>) -> bool {
    let path = lock_dir.join(CRED_STORE_ALERT_STAMP_FILE);
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(ts) = raw.trim().parse::<i64>() {
            if now.timestamp() - ts < CRED_STORE_ALERT_COOLDOWN_SECS {
                return false;
            }
        }
    }
    let _ = std::fs::write(&path, now.timestamp().to_string());
    true
}

fn clear_cred_store_alert_stamp(lock_dir: &Path) {
    let _ = std::fs::remove_file(lock_dir.join(CRED_STORE_ALERT_STAMP_FILE));
}

fn update_hint_from_db(db: &hearth_core::Database, lock_dir: &Path) {
    let has_scheduled = count_active_scheduled_sends(db).unwrap_or(0) > 0;
    let earliest_due_utc = earliest_upcoming_scheduled_due(db).ok().flatten();
    let _ = write_scheduled_send_hint(
        lock_dir,
        &ScheduledSendHint {
            has_scheduled,
            earliest_due_utc,
        },
    );
}

/// Headless CLI entry point invoked directly from `lib.rs::run()` before Tauri initialization.
pub fn run_cli_main() -> i32 {
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            tracing::error!(error = %err, "Failed starting background-send runtime");
            return 1;
        }
    };

    rt.block_on(async {
        let db_path = resolve_db_path();
        let config_path = resolve_config_path();
        let secrets = AppState::default_keychain();
        let notifier = OsBackgroundSendNotifier;
        let outcome = run_background_send_with_deps(
            &db_path,
            &config_path,
            secrets,
            &notifier,
            None,
            default_helper_dwell_window(),
            None,
        )
        .await;
        tracing::info!(?outcome, "background-send helper run finished");
        0
    })
}

/// Injectable headless background-send helper execution used by both production CLI and tests.
///
/// Privacy invariant: never logs subjects, recipients, bodies, keys, or tokens.
#[allow(clippy::too_many_arguments)]
pub async fn run_background_send_with_deps(
    db_path: &Path,
    config_path: &Path,
    secrets: Arc<dyn SecretStore>,
    notifier: &dyn BackgroundSendNotifier,
    provider_override: Option<Arc<dyn MailProvider>>,
    dwell_window: Duration,
    now_override: Option<DateTime<Utc>>,
) -> BackgroundSendRunOutcome {
    run_background_send_inner(
        db_path,
        config_path,
        secrets,
        notifier,
        provider_override,
        None,
        dwell_window,
        now_override,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_background_send_inner(
    db_path: &Path,
    config_path: &Path,
    secrets: Arc<dyn SecretStore>,
    notifier: &dyn BackgroundSendNotifier,
    provider_override: Option<Arc<dyn MailProvider>>,
    gmail_provider_override: Option<Arc<hearth_mail_gmail::GmailProvider>>,
    dwell_window: Duration,
    now_override: Option<DateTime<Utc>>,
) -> BackgroundSendRunOutcome {
    // 1. Respect user setting immediately before touching locks, Keychain, or SQLite (AC 99).
    let cfg = match load_or_default_config(config_path) {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!(error = %err, "background-send could not load config");
            return BackgroundSendRunOutcome::DisabledByConfig;
        }
    };
    if !cfg.sending.background_send_helper_enabled {
        return BackgroundSendRunOutcome::DisabledByConfig;
    }

    let lock_dir = db_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    // 2. Fast-exit if the full app is running (AC 100 — zero Keychain or SQLite I/O).
    if is_full_app_running(lock_dir) {
        return BackgroundSendRunOutcome::SkippedFullAppRunning;
    }

    // 3. Acquire exclusive single-sender OS lock (AC 66, 100).
    let _dispatcher_lock = match try_acquire_helper_dispatcher_lock(lock_dir) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            return if is_full_app_running(lock_dir) {
                BackgroundSendRunOutcome::SkippedFullAppRunning
            } else {
                BackgroundSendRunOutcome::SkippedLockBusy
            };
        }
        Err(err) => {
            tracing::warn!(error = %err, "background-send could not acquire dispatcher lock");
            return BackgroundSendRunOutcome::SkippedLockBusy;
        }
    };

    // 4. Non-secret wake hint fast-exit (avoids touching OS Keychain when idle).
    let started_at = now_override.unwrap_or_else(Utc::now);
    let hint = read_scheduled_send_hint(lock_dir);
    if should_helper_fast_exit_from_hint(hint.as_ref(), started_at, dwell_window) {
        return BackgroundSendRunOutcome::FastExitedByHint;
    }

    // 5. Open encrypted DB strictly via OS credential store with newer-schema refusal (AC 101, 107).
    let db = match open_encrypted_db_for_background_helper_with_secrets(
        db_path,
        Arc::clone(&secrets),
    ) {
        Ok(Some(db)) => {
            clear_cred_store_alert_stamp(lock_dir);
            db
        }
        Ok(None) => return BackgroundSendRunOutcome::NoDatabase,
        Err(DbUnlockError::NewerSchemaVersion { found, supported }) => {
            tracing::warn!(
                found,
                supported,
                "background-send helper found newer database schema; exiting without sending"
            );
            return BackgroundSendRunOutcome::ExitedNewerSchema { found, supported };
        }
        Err(err) => {
            tracing::warn!(
                reason = err.reason_code(),
                "background-send helper could not unlock encrypted database from OS credential store"
            );
            if should_post_cred_store_alert(lock_dir, started_at) {
                notifier.notify(&build_helper_credential_store_notification());
            }
            return BackgroundSendRunOutcome::CredentialStoreUnavailable;
        }
    };

    let mut state = match AppState::for_background_helper(
        db,
        db_path.to_path_buf(),
        secrets,
        config_path.to_path_buf(),
        provider_override,
    ) {
        Ok(s) => s,
        Err(err) => {
            tracing::warn!(error = %err, "background-send failed initializing headless state");
            return BackgroundSendRunOutcome::CredentialStoreUnavailable;
        }
    };
    if let Some(gmail) = gmail_provider_override {
        state.gmail_provider = gmail;
    }

    let _ = sweep_startup_orphans(&state.db);
    let _ = reconcile_sending_on_launch(&state.db);

    let notifications_enabled = cfg.notifications.enabled;
    let sink = NoopEventSink;
    let mut sent = 0usize;
    let mut failed = 0usize;
    let mut missed = 0usize;
    let mut yielded_to_full_app = false;

    // 6. Resolve any `unknown` scheduled rows from a prior crash before sending new rows.
    if let Ok(unknown_rows) = list_unknown_sends(&state.db) {
        for row in unknown_rows.into_iter().filter(|r| r.scheduled) {
            if is_full_app_running(lock_dir) {
                yielded_to_full_app = true;
                break;
            }
            let subject = row.parse_payload().map(|p| p.subject).unwrap_or_default();
            match resolve_unknown_send_row(&state, &sink, &row).await {
                SendQueueStatus::Sent => {
                    sent += 1;
                    if notifications_enabled {
                        notifier.notify(&build_scheduled_sent_notification(
                            &row.id,
                            &row.account_id,
                            &subject,
                        ));
                    }
                }
                SendQueueStatus::Failed => {
                    failed += 1;
                    let reason = hearth_core::get_queued_send(&state.db, &row.id)
                        .ok()
                        .flatten()
                        .and_then(|r| r.last_error)
                        .unwrap_or_else(|| "Could not confirm message delivery.".to_string());
                    notifier.notify(&build_scheduled_failed_notification(
                        &row.id,
                        &row.account_id,
                        &subject,
                        &reason,
                    ));
                }
                _ => {}
            }
        }
    }

    // 7. Dispatch due scheduled rows (`scheduled_only = true`), dwelling up to `dwell_window`
    //    if another scheduled message becomes due shortly and the full app has not started.
    let dwell_deadline = started_at + dwell_window;
    let mut first_iteration = true;

    while !yielded_to_full_app {
        let now = if first_iteration {
            first_iteration = false;
            started_at
        } else {
            now_override.unwrap_or_else(Utc::now)
        };

        for _ in 0..MAX_HELPER_ROWS_PER_PASS {
            if is_full_app_running(lock_dir) {
                yielded_to_full_app = true;
                break;
            }
            let Ok(candidates) = list_due_queued_one_per_account_ex(&state.db, now, true) else {
                break;
            };
            if candidates.is_empty() {
                break;
            }

            let mut progressed = false;
            for candidate in candidates {
                if is_full_app_running(lock_dir) {
                    yielded_to_full_app = true;
                    break;
                }
                match claim_due_send_ex(&state.db, &candidate.id, now, true) {
                    Ok(ClaimDueSendOutcome::MarkedMissed(missed_row)) => {
                        progressed = true;
                        missed += 1;
                        let subject = missed_row
                            .parse_payload()
                            .map(|p| p.subject)
                            .unwrap_or_default();
                        notifier.notify(&build_scheduled_missed_notification(
                            &missed_row.id,
                            &missed_row.account_id,
                            &subject,
                        ));
                    }
                    Ok(ClaimDueSendOutcome::Claimed(claimed)) => {
                        progressed = true;
                        let subject = claimed
                            .parse_payload()
                            .map(|p| p.subject)
                            .unwrap_or_default();
                        let queue_id = claimed.id.clone();
                        let account_id = claimed.account_id.clone();
                        let result = dispatch_claimed_row(&state, &sink, claimed).await;
                        match result.status.as_str() {
                            "sent" => {
                                sent += 1;
                                if notifications_enabled {
                                    notifier.notify(&build_scheduled_sent_notification(
                                        &queue_id,
                                        &account_id,
                                        &subject,
                                    ));
                                }
                            }
                            "failed" => {
                                failed += 1;
                                let reason = result.error.unwrap_or_else(|| {
                                    "Unable to send scheduled message.".to_string()
                                });
                                notifier.notify(&build_scheduled_failed_notification(
                                    &queue_id,
                                    &account_id,
                                    &subject,
                                    &reason,
                                ));
                            }
                            _ => {}
                        }
                    }
                    Ok(ClaimDueSendOutcome::NotEligible) | Err(_) => {}
                }
            }

            if !progressed || yielded_to_full_app {
                break;
            }
        }

        update_hint_from_db(&state.db, lock_dir);

        if yielded_to_full_app || dwell_window <= Duration::zero() || now_override.is_some() {
            break;
        }

        let Some(next_due) = earliest_upcoming_scheduled_due(&state.db).ok().flatten() else {
            break;
        };
        if next_due > dwell_deadline {
            break;
        }

        // Wait until `next_due` (checking every 200ms whether the full app opened).
        loop {
            if is_full_app_running(lock_dir) {
                yielded_to_full_app = true;
                break;
            }
            let current = Utc::now();
            if current >= next_due || current >= dwell_deadline {
                break;
            }
            tokio::time::sleep(StdDuration::from_millis(DWELL_POLL_INTERVAL_MS)).await;
        }
    }

    update_hint_from_db(&state.db, lock_dir);

    BackgroundSendRunOutcome::Completed {
        sent,
        failed,
        missed,
        yielded_to_full_app,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use hearth_core::{
        enqueue_send, get_queued_send, insert_draft_attachment, list_draft_attachments,
        open_or_migrate_encrypted_db_with_secrets, save_config, Account, AppConfig,
        DraftAttachmentInsert, EmailAddress, HearthError, InMemorySecretStore, MailProviderKind,
        NetworkLogEntry, NetworkLogPurpose, NewQueuedSend, QueuedSendPayload, SendQueueKind,
        SendQueueStatus,
    };

    use crate::fake_provider::{FakeMailProvider, DEMO_PERSONAL_ACCOUNT_ID};
    use crate::send_lock::acquire_full_app_running_lock;
    use crate::storage;

    #[derive(Default)]
    struct RecordingNotifier {
        sent: Mutex<Vec<ScheduledNotificationSpec>>,
    }

    impl RecordingNotifier {
        fn items(&self) -> Vec<ScheduledNotificationSpec> {
            self.sent.lock().unwrap().clone()
        }
    }

    impl BackgroundSendNotifier for RecordingNotifier {
        fn notify(&self, spec: &ScheduledNotificationSpec) {
            self.sent.lock().unwrap().push(spec.clone());
        }
    }

    struct CountingSecretStore {
        inner: InMemorySecretStore,
        reads: AtomicUsize,
        fail_reads: bool,
    }

    impl CountingSecretStore {
        fn new(fail_reads: bool) -> Self {
            Self {
                inner: InMemorySecretStore::new(),
                reads: AtomicUsize::new(0),
                fail_reads,
            }
        }

        fn read_count(&self) -> usize {
            self.reads.load(Ordering::SeqCst)
        }
    }

    impl SecretStore for CountingSecretStore {
        fn set_secret(&self, key: &str, value: &str) -> hearth_core::Result<()> {
            self.inner.set_secret(key, value)
        }

        fn get_secret(&self, key: &str) -> hearth_core::Result<Option<String>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            if self.fail_reads {
                return Err(HearthError::SecretStore("Keychain locked".to_string()));
            }
            self.inner.get_secret(key)
        }

        fn delete_secret(&self, key: &str) -> hearth_core::Result<()> {
            self.inner.delete_secret(key)
        }
    }

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_encrypted_db_with_account(
        dir: &Path,
        secrets: Arc<dyn SecretStore>,
    ) -> (PathBuf, PathBuf, hearth_core::Database) {
        let db_path = dir.join("hearth.db");
        let cfg_path = dir.join("config.toml");
        save_config(&cfg_path, &AppConfig::default()).unwrap();

        let opened = open_or_migrate_encrypted_db_with_secrets(&db_path, secrets, None)
            .expect("create encrypted test DB");
        let now = Utc::now();
        storage::upsert_account(
            &opened.db,
            &Account {
                id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider: MailProviderKind::Gmail,
                email: "alice@example.com".to_string(),
                display_name: Some("Alice Example".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        (db_path, cfg_path, opened.db)
    }

    fn sample_payload(
        subject: &str,
        confirmed: bool,
        attachment_ids: Vec<String>,
    ) -> QueuedSendPayload {
        QueuedSendPayload {
            account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
            to: vec![EmailAddress {
                name: Some("Bob Example".to_string()),
                email: "bob@example.com".to_string(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: subject.to_string(),
            body_text: "Synthetic example.com scheduled message body".to_string(),
            body_html: Some("<p>Synthetic example.com scheduled message body</p>".to_string()),
            thread_id: None,
            in_reply_to_message_id: None,
            user_confirmed_send: confirmed,
            attachment_ids,
            gmail_draft_id: None,
        }
    }

    #[tokio::test]
    async fn helper_exits_immediately_when_disabled_in_config() {
        let dir = temp_dir("hearth-bg-disabled");
        let secrets = Arc::new(CountingSecretStore::new(false));
        let (db_path, cfg_path, _db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);

        let mut cfg = AppConfig::default();
        cfg.sending.background_send_helper_enabled = false;
        save_config(&cfg_path, &cfg).unwrap();

        let reads_before = secrets.read_count();
        let notifier = RecordingNotifier::default();
        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(Arc::new(FakeMailProvider::new())),
            Duration::zero(),
            None,
        )
        .await;

        assert_eq!(outcome, BackgroundSendRunOutcome::DisabledByConfig);
        assert_eq!(secrets.read_count(), reads_before);
        assert!(notifier.items().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_fast_exits_when_full_app_running_or_hint_says_nothing_due() {
        let dir = temp_dir("hearth-bg-fast-exit");
        let secrets = Arc::new(CountingSecretStore::new(false));
        let (db_path, cfg_path, _db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);
        let notifier = RecordingNotifier::default();

        // Case A: full app holds `send-dispatcher-app.lock` -> fast-exit without reading Keychain.
        let app_lock = acquire_full_app_running_lock(&dir).unwrap().unwrap();
        let reads_before = secrets.read_count();
        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(Arc::new(FakeMailProvider::new())),
            Duration::seconds(65),
            None,
        )
        .await;
        assert_eq!(outcome, BackgroundSendRunOutcome::SkippedFullAppRunning);
        assert_eq!(secrets.read_count(), reads_before);
        drop(app_lock);

        // Case B: hint says next scheduled send is 2 hours away -> fast-exit without reading Keychain.
        let now = Utc::now();
        write_scheduled_send_hint(
            &dir,
            &ScheduledSendHint {
                has_scheduled: true,
                earliest_due_utc: Some(now + Duration::hours(2)),
            },
        )
        .unwrap();
        let reads_before_hint = secrets.read_count();
        let outcome_hint = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(Arc::new(FakeMailProvider::new())),
            Duration::seconds(65),
            Some(now),
        )
        .await;
        assert_eq!(outcome_hint, BackgroundSendRunOutcome::FastExitedByHint);
        assert_eq!(secrets.read_count(), reads_before_hint);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_exits_without_sending_on_newer_db_schema_ac107() {
        let dir = temp_dir("hearth-bg-newer-schema");
        let secrets = Arc::new(InMemorySecretStore::new());
        let (db_path, cfg_path, db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);

        let now = Utc::now();
        let row = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-newer-schema".to_string()),
                idempotency_key: "idem-newer-schema".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Future schema mail", true, vec![]),
                send_at: now - Duration::minutes(2),
                scheduled: true,
            },
        )
        .unwrap();

        // Simulate a newer app version having applied migration v99.
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, '0099_future', ?1)",
                rusqlite::params![now.to_rfc3339()],
            )?;
            Ok(())
        })
        .unwrap();
        drop(db);

        let fake = Arc::new(FakeMailProvider::new());
        let notifier = RecordingNotifier::default();
        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(fake.clone() as Arc<dyn MailProvider>),
            Duration::zero(),
            Some(now),
        )
        .await;

        assert_eq!(
            outcome,
            BackgroundSendRunOutcome::ExitedNewerSchema {
                found: 99,
                supported: hearth_core::LATEST_MIGRATION_VERSION,
            }
        );
        assert_eq!(fake.sent_count(), 0);
        assert!(notifier.items().is_empty());

        // Row remains queued in DB for the newer app to send at next launch.
        let reopened = open_or_migrate_encrypted_db_with_secrets(&db_path, secrets, None).unwrap();
        let stored = get_queued_send(&reopened.db, &row.id).unwrap().unwrap();
        assert_eq!(stored.status, SendQueueStatus::Queued);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_notifies_and_keeps_scheduled_when_credential_store_locked_ac101() {
        let dir = temp_dir("hearth-bg-cred-locked");
        let setup_secrets = Arc::new(InMemorySecretStore::new());
        let (db_path, cfg_path, db) =
            seed_encrypted_db_with_account(&dir, setup_secrets.clone() as Arc<dyn SecretStore>);

        let now = Utc::now();
        let row = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-locked".to_string()),
                idempotency_key: "idem-locked".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Locked keychain mail", true, vec![]),
                send_at: now - Duration::minutes(1),
                scheduled: true,
            },
        )
        .unwrap();
        drop(db);

        let locked_secrets = Arc::new(CountingSecretStore::new(true));
        let fake = Arc::new(FakeMailProvider::new());
        let notifier = RecordingNotifier::default();

        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            locked_secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(fake.clone() as Arc<dyn MailProvider>),
            Duration::zero(),
            Some(now),
        )
        .await;
        assert_eq!(
            outcome,
            BackgroundSendRunOutcome::CredentialStoreUnavailable
        );
        assert_eq!(fake.sent_count(), 0);
        let items = notifier.items();
        assert_eq!(items.len(), 1);
        assert!(items[0].title.contains("couldn't send a scheduled message"));

        // Running again right away is rate-limited so locked Keychain doesn't spam notifications.
        let outcome2 = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            locked_secrets as Arc<dyn SecretStore>,
            &notifier,
            Some(fake.clone() as Arc<dyn MailProvider>),
            Duration::zero(),
            Some(now + Duration::seconds(60)),
        )
        .await;
        assert_eq!(
            outcome2,
            BackgroundSendRunOutcome::CredentialStoreUnavailable
        );
        assert_eq!(notifier.items().len(), 1);

        // Message stayed scheduled untouched.
        let reopened =
            open_or_migrate_encrypted_db_with_secrets(&db_path, setup_secrets, None).unwrap();
        let stored = get_queued_send(&reopened.db, &row.id).unwrap().unwrap();
        assert_eq!(stored.status, SendQueueStatus::Queued);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_sends_only_scheduled_rows_logs_network_cleans_attachments_and_handles_missed_and_failed(
    ) {
        let dir = temp_dir("hearth-bg-dispatch");
        let secrets = Arc::new(InMemorySecretStore::new());
        let (db_path, cfg_path, db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);

        let mut cfg = AppConfig::default();
        cfg.notifications.enabled = true;
        save_config(&cfg_path, &cfg).unwrap();

        let now = Utc::now();

        // Attachment pinned to the scheduled send.
        let att = insert_draft_attachment(
            &db,
            DraftAttachmentInsert {
                id: None,
                draft_id: "draft-bg-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                file_name: "notes.txt".to_string(),
                mime_type: "text/plain".to_string(),
                bytes: b"synthetic attachment payload".to_vec(),
                is_inline: false,
                content_id: None,
                display_width: None,
                alt_text: None,
                width: None,
                height: None,
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();

        // 1. Non-scheduled undo-window row that is due -> helper MUST NOT send it (AC 102)!
        let undo_row = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("undo-not-scheduled".to_string()),
                idempotency_key: "idem-undo-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Undo window message", true, vec![]),
                send_at: now - Duration::seconds(30),
                scheduled: false,
            },
        )
        .unwrap();

        // 2. Due scheduled row (< 12h late) -> helper sends it, posts quiet notification, records
        //    network audit log, and prunes pinned attachment.
        let due_row = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-due-ok".to_string()),
                idempotency_key: "idem-sched-ok".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: Some("draft-bg-1".to_string()),
                kind: SendQueueKind::New,
                payload: sample_payload("Morning agenda", true, vec![att.id.clone()]),
                send_at: now - Duration::minutes(5),
                scheduled: true,
            },
        )
        .unwrap();

        // 3. Scheduled row >= 12h late -> held as `missed` and notifies with queue_id (AC 67, 104).
        let late_row = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-late-13h".to_string()),
                idempotency_key: "idem-sched-late".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Yesterday update", true, vec![]),
                send_at: now - Duration::hours(13),
                scheduled: true,
            },
        )
        .unwrap();

        drop(db);

        let fake = Arc::new(FakeMailProvider::new());
        let notifier = RecordingNotifier::default();
        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(fake.clone() as Arc<dyn MailProvider>),
            Duration::zero(),
            Some(now),
        )
        .await;

        assert_eq!(
            outcome,
            BackgroundSendRunOutcome::Completed {
                sent: 1,
                failed: 0,
                missed: 1,
                yielded_to_full_app: false,
            }
        );
        assert_eq!(fake.sent_count(), 1);
        assert_eq!(fake.sent_requests()[0].subject, "Morning agenda");
        assert_eq!(fake.sent_requests()[0].attachments.len(), 1);

        let notes = notifier.items();
        assert_eq!(notes.len(), 2);
        assert!(notes
            .iter()
            .any(|n| n.title == "Sent: Morning agenda" && n.quiet));
        assert!(notes.iter().any(|n| {
            n.title == "Scheduled message not sent: Yesterday update"
                && n.queue_id.as_deref() == Some("sched-late-13h")
                && !n.quiet
        }));

        // Verify DB states: undo row untouched, due row sent + attachment cleaned, late row missed,
        // and network_log recorded the MailSend request with zero AI entries (AC 102).
        let reopened =
            open_or_migrate_encrypted_db_with_secrets(&db_path, secrets.clone(), None).unwrap();
        assert_eq!(
            get_queued_send(&reopened.db, &undo_row.id)
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Queued
        );
        assert_eq!(
            get_queued_send(&reopened.db, &due_row.id)
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Sent
        );
        assert_eq!(
            get_queued_send(&reopened.db, &late_row.id)
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Missed
        );
        assert!(
            list_draft_attachments(&reopened.db, DEMO_PERSONAL_ACCOUNT_ID, "draft-bg-1")
                .unwrap()
                .is_empty()
        );
        let logs: Vec<NetworkLogEntry> = reopened.db.list_network_log(50).unwrap();
        assert!(!logs.iter().any(|e| {
            matches!(
                e.purpose,
                NetworkLogPurpose::Classify | NetworkLogPurpose::Draft
            )
        }));

        // 4. Now test failed scheduled send -> stays `failed` and posts failure notification with queue_id.
        let fail_row = enqueue_send(
            &reopened.db,
            NewQueuedSend {
                id: Some("sched-fail-auth".to_string()),
                idempotency_key: "idem-sched-fail".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Auth expired note", true, vec![]),
                send_at: now - Duration::seconds(10),
                scheduled: true,
            },
        )
        .unwrap();
        drop(reopened);

        // Clear stale hint so helper inspects DB.
        let _ = std::fs::remove_file(crate::send_lock::scheduled_send_hint_path(&dir));
        fake.set_next_send_error(Some(HearthError::AuthRequired {
            provider: "gmail".to_string(),
            message: "Sign in again to send.".to_string(),
        }));
        let fail_notifier = RecordingNotifier::default();
        let fail_outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &fail_notifier,
            Some(fake as Arc<dyn MailProvider>),
            Duration::zero(),
            Some(now),
        )
        .await;
        assert_eq!(
            fail_outcome,
            BackgroundSendRunOutcome::Completed {
                sent: 0,
                failed: 1,
                missed: 0,
                yielded_to_full_app: false,
            }
        );
        let fail_notes = fail_notifier.items();
        assert_eq!(fail_notes.len(), 1);
        assert_eq!(
            fail_notes[0].title,
            "Couldn't send scheduled message: Auth expired note"
        );
        assert_eq!(fail_notes[0].queue_id.as_deref(), Some("sched-fail-auth"));
        assert!(!fail_notes[0].quiet);

        let reopened2 = open_or_migrate_encrypted_db_with_secrets(&db_path, secrets, None).unwrap();
        assert_eq!(
            get_queued_send(&reopened2.db, &fail_row.id)
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Failed
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_dwells_for_imminent_send_and_yields_if_full_app_opens() {
        let dir = temp_dir("hearth-bg-dwell");
        let secrets = Arc::new(InMemorySecretStore::new());
        let (db_path, cfg_path, db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);

        // Schedule a message due in 150ms -> helper dwells briefly and delivers it within the window.
        let due_soon = Utc::now() + Duration::milliseconds(150);
        let row = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-dwell-ok".to_string()),
                idempotency_key: "idem-dwell-ok".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Imminent scheduled mail", true, vec![]),
                send_at: due_soon,
                scheduled: true,
            },
        )
        .unwrap();
        drop(db);

        let fake = Arc::new(FakeMailProvider::new());
        let notifier = RecordingNotifier::default();
        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(fake.clone() as Arc<dyn MailProvider>),
            Duration::seconds(2),
            None,
        )
        .await;
        assert_eq!(
            outcome,
            BackgroundSendRunOutcome::Completed {
                sent: 1,
                failed: 0,
                missed: 0,
                yielded_to_full_app: false,
            }
        );
        assert_eq!(fake.sent_count(), 1);

        let reopened =
            open_or_migrate_encrypted_db_with_secrets(&db_path, secrets.clone(), None).unwrap();
        assert_eq!(
            get_queued_send(&reopened.db, &row.id)
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Sent
        );

        // Schedule a message due in 2s, start helper dwelling, then acquire full-app lock after 100ms
        // -> helper must yield immediately without sending (AC 100)!
        let _row2 = enqueue_send(
            &reopened.db,
            NewQueuedSend {
                id: Some("sched-dwell-yield".to_string()),
                idempotency_key: "idem-dwell-yield".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Yield to full app", true, vec![]),
                send_at: Utc::now() + Duration::seconds(2),
                scheduled: true,
            },
        )
        .unwrap();
        drop(reopened);

        let _ = std::fs::remove_file(crate::send_lock::scheduled_send_hint_path(&dir));
        let dir_for_app = dir.clone();
        let app_opener = tokio::spawn(async move {
            tokio::time::sleep(StdDuration::from_millis(120)).await;
            let lock = acquire_full_app_running_lock(&dir_for_app)
                .unwrap()
                .expect("full app acquires app-running lock");
            tokio::time::sleep(StdDuration::from_millis(500)).await;
            drop(lock);
        });

        let yield_outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets as Arc<dyn SecretStore>,
            &notifier,
            Some(fake.clone() as Arc<dyn MailProvider>),
            Duration::seconds(5),
            None,
        )
        .await;
        app_opener.await.unwrap();

        assert_eq!(
            yield_outcome,
            BackgroundSendRunOutcome::Completed {
                sent: 0,
                failed: 0,
                missed: 0,
                yielded_to_full_app: true,
            }
        );
        // Only the first message was sent; the second was yielded to the full app!
        assert_eq!(fake.sent_count(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_records_mail_send_in_network_audit_log_via_real_gmail_provider_ac102() {
        use hearth_mail_gmail::{
            network::DatabaseNetworkLogSink as GmailDbNetworkLogSink, GmailConfig,
            GmailOAuthClientKind, GmailProvider, OAuthTokens,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let body = r#"{"id":"gmail-bg-msg-1","threadId":"gmail-bg-thr-1"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.flush().await;
            }
        });

        let dir = temp_dir("hearth-bg-audit-log");
        let secrets = Arc::new(InMemorySecretStore::new());
        let (db_path, cfg_path, db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);

        let tokens = OAuthTokens {
            access_token: "synthetic-bg-access-token".to_string(),
            refresh_token: Some("synthetic-bg-refresh-token".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.send".to_string()),
            expires_at: Some(Utc::now() + Duration::hours(1)),
            client_kind: GmailOAuthClientKind::default(),
        };
        hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), DEMO_PERSONAL_ACCOUNT_ID, &tokens)
            .unwrap();

        let now = Utc::now();
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-audit-1".to_string()),
                idempotency_key: "idem-audit-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload: sample_payload("Audit log check", true, vec![]),
                send_at: now - Duration::seconds(5),
                scheduled: true,
            },
        )
        .unwrap();

        let gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}"),
                ..GmailConfig::default()
            },
            secrets.clone() as Arc<dyn SecretStore>,
            Arc::new(GmailDbNetworkLogSink::new(db.clone())),
        ));
        drop(db);

        let notifier = RecordingNotifier::default();
        let outcome = run_background_send_with_deps(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            Some(gmail_provider as Arc<dyn MailProvider>),
            Duration::zero(),
            Some(now),
        )
        .await;
        server.await.unwrap();

        assert_eq!(
            outcome,
            BackgroundSendRunOutcome::Completed {
                sent: 1,
                failed: 0,
                missed: 0,
                yielded_to_full_app: false,
            }
        );

        let reopened = open_or_migrate_encrypted_db_with_secrets(&db_path, secrets, None).unwrap();
        let logs = reopened.db.list_network_log(50).unwrap();
        assert!(logs
            .iter()
            .any(|e| e.purpose == NetworkLogPurpose::MailSend));
        assert!(!logs.iter().any(|e| {
            matches!(
                e.purpose,
                NetworkLogPurpose::Classify | NetworkLogPurpose::Draft
            )
        }));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn helper_deletes_synced_gmail_draft_after_scheduled_send_ac81() {
        use hearth_mail_gmail::{
            network::DatabaseNetworkLogSink as GmailDbNetworkLogSink, GmailConfig,
            GmailOAuthClientKind, GmailProvider, OAuthTokens,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_c = Arc::clone(&seen_requests);
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                while let Ok(n) = stream.read(&mut tmp).await {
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
                let head = String::from_utf8_lossy(&buf);
                let first_line = head.lines().next().unwrap_or("").to_string();
                seen_c.lock().unwrap().push(first_line.clone());

                let (status, body) = if first_line.starts_with("POST /gmail/v1/users/me/messages/send")
                {
                    (
                        "200 OK",
                        r#"{"id":"gmail-bg-sent-ac81","threadId":"gmail-bg-thr-ac81"}"#,
                    )
                } else if first_line.starts_with("DELETE /gmail/v1/users/me/drafts/dr-bg-ac81") {
                    ("204 No Content", "")
                } else {
                    ("404 Not Found", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
            }
        });

        let dir = temp_dir("hearth-bg-draft-cleanup");
        let secrets = Arc::new(InMemorySecretStore::new());
        let (db_path, cfg_path, db) =
            seed_encrypted_db_with_account(&dir, secrets.clone() as Arc<dyn SecretStore>);

        hearth_core::ensure_account_draft_sync_row(
            &db,
            DEMO_PERSONAL_ACCOUNT_ID,
            MailProviderKind::Gmail,
        )
        .unwrap();
        hearth_core::complete_draft_sync_disclosure(&db, &[]).unwrap();

        let tokens = OAuthTokens {
            access_token: "synthetic-bg-access-token".to_string(),
            refresh_token: Some("synthetic-bg-refresh-token".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: Some(Utc::now() + Duration::hours(1)),
            client_kind: GmailOAuthClientKind::default(),
        };
        hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), DEMO_PERSONAL_ACCOUNT_ID, &tokens)
            .unwrap();

        let now = Utc::now();
        let mut payload = sample_payload("Scheduled with synced draft", true, vec![]);
        payload.gmail_draft_id = Some("dr-bg-ac81".to_string());
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sched-bg-draft-1".to_string()),
                idempotency_key: "idem-bg-draft-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: SendQueueKind::New,
                payload,
                send_at: now - Duration::seconds(5),
                scheduled: true,
            },
        )
        .unwrap();

        let gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}"),
                ..GmailConfig::default()
            },
            secrets.clone() as Arc<dyn SecretStore>,
            Arc::new(GmailDbNetworkLogSink::new(db.clone())),
        ));
        drop(db);

        let notifier = RecordingNotifier::default();
        let outcome = run_background_send_inner(
            &db_path,
            &cfg_path,
            secrets.clone() as Arc<dyn SecretStore>,
            &notifier,
            None,
            Some(gmail_provider),
            Duration::zero(),
            Some(now),
        )
        .await;
        server.abort();

        assert_eq!(
            outcome,
            BackgroundSendRunOutcome::Completed {
                sent: 1,
                failed: 0,
                missed: 0,
                yielded_to_full_app: false,
            }
        );

        let reqs = seen_requests.lock().unwrap().clone();
        assert!(
            reqs.iter()
                .any(|line| line.starts_with("POST /gmail/v1/users/me/messages/send")),
            "expected send request, got {reqs:?}"
        );
        assert!(
            reqs.iter()
                .any(|line| line.starts_with("DELETE /gmail/v1/users/me/drafts/dr-bg-ac81")),
            "expected post-send Gmail draft delete in --background-send, got {reqs:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
