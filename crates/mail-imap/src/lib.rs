//! IMAP + SMTP mail provider with mandatory TLS/STARTTLS, app-password Keychain auth,
//! Gmail `X-GM-THRID`/`X-GM-LABELS` compatibility, Generic IMAP threading/folder moves,
//! Sent-folder deduplication, IDLE push watcher, and auth-revocation circuit breaker.

pub mod cursor;
pub mod guard;
pub mod imap_proto;
pub mod labels;
pub mod mime;
pub mod network;
pub mod presets;
pub mod smtp_proto;
pub mod threading;
pub mod tls;

#[cfg(test)]
mod test_server;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Datelike, Duration as ChronoDuration, Utc};
use hearth_core::{
    imap_password_secret_key, normalize_app_password, Account, AttachmentInfo, Database,
    EmailAddress, FetchedThread, HearthError, ImapAccountConfig, ImapConnectionParams,
    ImapConnectionTestResult, ImapDiscoveredFolders, ImapTestStep, ImapTestStepResult,
    ImapTlsMode, KeychainSecretStore, Label, MailProvider, MailProviderKind, Message,
    NetworkLogPurpose, OpKind, Operation, Result, SecretStore, SendResult, SyncResult, Thread,
    UserInitiatedSend, GMAIL_SPAM_LABEL, SPAM_CATEGORY_ID,
};
use serde_json::{Map, Value};
use tokio::sync::{mpsc, watch};

use crate::cursor::{FolderCursor, ImapSyncCursor};
use crate::guard::{
    AuthFailureGuard, ConnectionLimiter, AUTH_FAILURE_WINDOW_SECS, MAX_AUTH_FAILURES_PER_WINDOW,
    MAX_IDLE_IMAP_CONNECTIONS, MAX_REGULAR_IMAP_CONNECTIONS,
};
use crate::imap_proto::{quote_imap_string, FetchedImapMessage, IdleOutcome, ImapProtoError, ImapSession};
use crate::labels::{
    classify_label_kind, derive_message_labels, discover_special_folders,
    gmail_xgm_label_to_hearth, hearth_label_to_gmail_xgm, is_canonical_gmail_category_label,
    SpecialFolders, GMAIL_IMAP_CATEGORY_QUERIES,
};
use crate::mime::{
    build_outbound_rfc822, deterministic_message_id, normalize_content_id, parse_date_header,
    parse_raw_attachments, parse_raw_inline_cid_parts, parse_raw_mime_message, ParsedAttachment,
    ParsedMimeMessage,
};
use crate::network::{DatabaseNetworkLogSink, NetworkLogSink, NoopNetworkLogSink};
use crate::presets::{sanitize_secret_text, ResolvedEndpoints};
use crate::smtp_proto::{SmtpProtoError, SmtpSession};
use crate::threading::{
    assign_generic_thread_ids, canonicalize_message_id, generic_thread_id_from_root,
    gmail_thrid_to_api_hex, api_hex_to_gmail_thrid, HeaderThreadInput,
};
use crate::tls::TlsClientConfig;

pub use crate::guard::AccountAuthGuardState;
pub use crate::network::InMemoryNetworkLogSink;

const HEADER_IMAP_FOLDER: &str = "X-Hearth-Imap-Folder";
const HEADER_IMAP_UIDVALIDITY: &str = "X-Hearth-Imap-UidValidity";
const HEADER_IMAP_UID: &str = "X-Hearth-Imap-Uid";
const HEADER_IMAP_GMAIL_THRID: &str = "X-Hearth-Imap-Gmail-Thrid";
const HEADER_IMAP_GMAIL_MSGID: &str = "X-Hearth-Imap-Gmail-Msgid";

/// Maximum number of Sent messages/threads fetched on initial sync or one-time 30-day Sent backfill.
pub const SENT_BACKFILL_MAX_THREADS: usize = 500;
/// Lookback window in days for the one-time Sent backfill (`UID SEARCH SINCE <DD-Mon-YYYY>`).
pub const SENT_BACKFILL_DAYS: u32 = 30;

/// Configuration for [`ImapProvider`].
#[derive(Debug, Clone)]
pub struct ImapConfig {
    pub initial_sync_max_threads: usize,
    pub sent_sync_max_threads: usize,
    pub spam_sync_max_threads: usize,
    pub request_timeout: Duration,
    pub max_regular_connections_per_account: usize,
    pub max_idle_connections_per_account: usize,
    pub max_failed_auths_per_window: usize,
    pub auth_failure_window: Duration,
    pub initial_sync_batch_size: usize,
    pub idle_refresh_interval: Duration,
    pub idle_reconnect_base_backoff: Duration,
    pub idle_reconnect_max_backoff: Duration,
}

impl Default for ImapConfig {
    fn default() -> Self {
        Self {
            initial_sync_max_threads: 100,
            sent_sync_max_threads: SENT_BACKFILL_MAX_THREADS,
            spam_sync_max_threads: 25,
            request_timeout: Duration::from_secs(30),
            max_regular_connections_per_account: MAX_REGULAR_IMAP_CONNECTIONS,
            max_idle_connections_per_account: MAX_IDLE_IMAP_CONNECTIONS,
            max_failed_auths_per_window: MAX_AUTH_FAILURES_PER_WINDOW,
            auth_failure_window: Duration::from_secs(AUTH_FAILURE_WINDOW_SECS as u64),
            initial_sync_batch_size: 10,
            idle_refresh_interval: Duration::from_secs(24 * 60),
            idle_reconnect_base_backoff: Duration::from_secs(1),
            idle_reconnect_max_backoff: Duration::from_secs(60),
        }
    }
}

/// Summary returned after a one-time IMAP Sent backfill completes cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImapSentBackfillResult {
    pub account_id: String,
    pub sent_folder: Option<String>,
    pub threads_fetched: usize,
    pub messages_fetched: usize,
    pub completed_at: DateTime<Utc>,
}

/// Detailed IMAP sync output matching `GmailSyncDetails`.
#[derive(Debug, Clone)]
pub struct ImapSyncDetails {
    pub result: SyncResult,
    pub fetched_threads: Vec<FetchedThread>,
    pub deleted_thread_ids: Vec<String>,
    /// Whether the IMAP server advertised Gmail's `X-GM-EXT-1` capability during this sync.
    pub gmail_ext_supported: bool,
    /// Whether canonical Gmail `CATEGORY_*` labels were obtained during this sync
    /// (from `X-GM-LABELS` or batched `UID SEARCH X-GM-RAW "category:..."` queries).
    pub gmail_categories_synced: bool,
}

/// Cached locator for an IMAP message so `apply_op`, `fetch_thread`, and attachments
/// can find messages without scanning every folder on every call.
#[derive(Debug, Clone)]
struct MessageLocator {
    folder: String,
    uid: u32,
    message_id_header: Option<String>,
    provider_thread_id: String,
}

#[derive(Debug, Default)]
struct AccountLocatorCache {
    /// `provider_message_id` -> locator
    by_message_id: HashMap<String, MessageLocator>,
    /// `provider_thread_id` -> set of `provider_message_id`s
    by_thread_id: HashMap<String, Vec<String>>,
}

/// IMAP/SMTP mail backend implementing `hearth_core::MailProvider`.
#[derive(Clone)]
pub struct ImapProvider {
    config: ImapConfig,
    db: Database,
    secrets: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    tls: TlsClientConfig,
    limiter: ConnectionLimiter,
    auth_guard: AuthFailureGuard,
    locators: Arc<Mutex<HashMap<String, AccountLocatorCache>>>,
}

impl Default for ImapProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl ImapProvider {
    /// Creates an `ImapProvider` with default settings and macOS Keychain secret storage.
    pub fn new() -> Self {
        let db = Database::open_in_memory().expect("in-memory SQLite database must open");
        Self::with_tls_and_sink(
            ImapConfig::default(),
            db,
            Arc::new(KeychainSecretStore::default()),
            Arc::new(NoopNetworkLogSink),
            TlsClientConfig::production(),
        )
    }

    /// Creates an `ImapProvider` backed by Hearth Mail's SQLite `Database` (for IMAP account
    /// configs and `network_log`) and `SecretStore` (macOS Keychain at runtime).
    pub fn with_dependencies(
        config: ImapConfig,
        db: Database,
        secrets: Arc<dyn SecretStore>,
    ) -> Self {
        let sink = Arc::new(DatabaseNetworkLogSink::new(db.clone()));
        Self::with_tls_and_sink(config, db, secrets, sink, TlsClientConfig::production())
    }

    /// Full dependency-injection constructor used by tests to supply a custom loopback TLS root
    /// certificate store and an inspectable `NetworkLogSink`.
    pub fn with_tls_and_sink(
        config: ImapConfig,
        db: Database,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        tls: TlsClientConfig,
    ) -> Self {
        let limiter = ConnectionLimiter::new(
            config.max_regular_connections_per_account,
            config.max_idle_connections_per_account,
        );
        let auth_guard = AuthFailureGuard::new(
            config.max_failed_auths_per_window,
            config.auth_failure_window,
        );
        Self {
            config,
            db,
            secrets,
            network_log,
            tls,
            limiter,
            auth_guard,
            locators: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn config(&self) -> &ImapConfig {
        &self.config
    }

    pub fn connection_limiter(&self) -> &ConnectionLimiter {
        &self.limiter
    }

    pub fn auth_guard(&self) -> &AuthFailureGuard {
        &self.auth_guard
    }

    /// Clears the in-memory auth circuit breaker for `account_id` (paired with DB reconnect reset).
    pub fn reset_auth_circuit_breaker(&self, account_id: &str) {
        self.auth_guard.record_auth_success(account_id);
    }

    /// Validates IMAP connect + login + folder listing and SMTP connect + login.
    ///
    /// Sends NOTHING and saves NOTHING (AC 5). Reports the exact failing step and classifies
    /// Google authentication failures without leaking the app password (AC 4, AC 13).
    pub async fn test_connection(&self, params: &ImapConnectionParams) -> ImapConnectionTestResult {
        let raw_password = &params.app_password;
        let password = normalize_app_password(raw_password);

        let endpoints = match ResolvedEndpoints::from_params(params) {
            Ok(ep) => ep,
            Err(err) => {
                let sanitized = sanitize_secret_text(&err.to_string(), raw_password);
                return ImapConnectionTestResult {
                    ok: false,
                    steps: vec![ImapTestStepResult {
                        step: ImapTestStep::ImapConnect,
                        ok: false,
                        latency_ms: 0,
                        error: Some(sanitized.clone()),
                    }],
                    failed_step: Some(ImapTestStep::ImapConnect),
                    error: Some(sanitized),
                    is_google_auth_failure: false,
                    is_auth_failure: false,
                    supports_idle: false,
                    is_gmail_ext: false,
                    resolved_imap_host: params.imap_host.clone().unwrap_or_default(),
                    resolved_imap_port: params.imap_port.unwrap_or(993),
                    resolved_imap_tls_mode: params.imap_tls_mode.unwrap_or(ImapTlsMode::Tls),
                    resolved_smtp_host: params.smtp_host.clone().unwrap_or_default(),
                    resolved_smtp_port: params.smtp_port.unwrap_or(465),
                    resolved_smtp_tls_mode: params.smtp_tls_mode.unwrap_or(ImapTlsMode::Tls),
                    folders: None,
                };
            }
        };

        let mut steps = Vec::new();
        let is_google = endpoints.is_google();

        if password.is_empty() {
            let msg = "App password cannot be empty".to_string();
            steps.push(ImapTestStepResult {
                step: ImapTestStep::ImapAuth,
                ok: false,
                latency_ms: 0,
                error: Some(msg.clone()),
            });
            return ImapConnectionTestResult {
                ok: false,
                steps,
                failed_step: Some(ImapTestStep::ImapAuth),
                error: Some(msg),
                is_google_auth_failure: is_google,
                is_auth_failure: true,
                supports_idle: false,
                is_gmail_ext: false,
                resolved_imap_host: endpoints.imap_host,
                resolved_imap_port: endpoints.imap_port,
                resolved_imap_tls_mode: endpoints.imap_tls_mode,
                resolved_smtp_host: endpoints.smtp_host,
                resolved_smtp_port: endpoints.smtp_port,
                resolved_smtp_tls_mode: endpoints.smtp_tls_mode,
                folders: None,
            };
        }

        // Step 1: IMAP connect (TLS/STARTTLS mandatory)
        let s1 = Instant::now();
        let mut imap = match ImapSession::connect(
            &endpoints.imap_host,
            endpoints.imap_port,
            endpoints.imap_tls_mode,
            &self.tls,
            self.config.request_timeout,
            self.network_log.as_ref(),
            NetworkLogPurpose::MailSync,
        )
        .await
        {
            Ok(session) => {
                steps.push(ImapTestStepResult {
                    step: ImapTestStep::ImapConnect,
                    ok: true,
                    latency_ms: s1.elapsed().as_millis() as u64,
                    error: None,
                });
                session
            }
            Err(err) => {
                let sanitized = sanitize_secret_text(&err.to_string(), raw_password);
                steps.push(ImapTestStepResult {
                    step: ImapTestStep::ImapConnect,
                    ok: false,
                    latency_ms: s1.elapsed().as_millis() as u64,
                    error: Some(sanitized.clone()),
                });
                return ImapConnectionTestResult {
                    ok: false,
                    steps,
                    failed_step: Some(ImapTestStep::ImapConnect),
                    error: Some(sanitized),
                    is_google_auth_failure: false,
                    is_auth_failure: false,
                    supports_idle: false,
                    is_gmail_ext: false,
                    resolved_imap_host: endpoints.imap_host,
                    resolved_imap_port: endpoints.imap_port,
                    resolved_imap_tls_mode: endpoints.imap_tls_mode,
                    resolved_smtp_host: endpoints.smtp_host,
                    resolved_smtp_port: endpoints.smtp_port,
                    resolved_smtp_tls_mode: endpoints.smtp_tls_mode,
                    folders: None,
                };
            }
        };

        // Step 2: IMAP auth
        let s2 = Instant::now();
        if let Err(err) = imap
            .login(
                &endpoints.username,
                &password,
                self.network_log.as_ref(),
                NetworkLogPurpose::MailSync,
            )
            .await
        {
            let sanitized = sanitize_secret_text(&err.to_string(), raw_password);
            let is_auth = err.is_auth_failure();
            steps.push(ImapTestStepResult {
                step: ImapTestStep::ImapAuth,
                ok: false,
                latency_ms: s2.elapsed().as_millis() as u64,
                error: Some(sanitized.clone()),
            });
            return ImapConnectionTestResult {
                ok: false,
                steps,
                failed_step: Some(ImapTestStep::ImapAuth),
                error: Some(sanitized),
                is_google_auth_failure: is_google && is_auth,
                is_auth_failure: is_auth,
                supports_idle: imap.supports_idle(),
                is_gmail_ext: imap.is_gmail_ext(),
                resolved_imap_host: endpoints.imap_host,
                resolved_imap_port: endpoints.imap_port,
                resolved_imap_tls_mode: endpoints.imap_tls_mode,
                resolved_smtp_host: endpoints.smtp_host,
                resolved_smtp_port: endpoints.smtp_port,
                resolved_smtp_tls_mode: endpoints.smtp_tls_mode,
                folders: None,
            };
        }
        steps.push(ImapTestStepResult {
            step: ImapTestStep::ImapAuth,
            ok: true,
            latency_ms: s2.elapsed().as_millis() as u64,
            error: None,
        });

        let supports_idle = imap.supports_idle();
        let is_gmail_ext = imap.is_gmail_ext();

        // Step 3: IMAP folder listing & RFC 6154 special-use discovery
        let s3 = Instant::now();
        let discovered_folders = match imap
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await
        {
            Ok(mailboxes) => {
                let special = discover_special_folders(&mailboxes);
                steps.push(ImapTestStepResult {
                    step: ImapTestStep::ImapFolders,
                    ok: true,
                    latency_ms: s3.elapsed().as_millis() as u64,
                    error: None,
                });
                ImapDiscoveredFolders {
                    inbox: special.inbox,
                    sent: special.sent,
                    trash: special.trash,
                    junk: special.junk,
                    all_mail: special.all_mail,
                    drafts: special.drafts,
                    folder_count: mailboxes.len(),
                }
            }
            Err(err) => {
                let sanitized = sanitize_secret_text(&err.to_string(), raw_password);
                steps.push(ImapTestStepResult {
                    step: ImapTestStep::ImapFolders,
                    ok: false,
                    latency_ms: s3.elapsed().as_millis() as u64,
                    error: Some(sanitized.clone()),
                });
                imap.logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                    .await;
                return ImapConnectionTestResult {
                    ok: false,
                    steps,
                    failed_step: Some(ImapTestStep::ImapFolders),
                    error: Some(sanitized),
                    is_google_auth_failure: false,
                    is_auth_failure: false,
                    supports_idle,
                    is_gmail_ext,
                    resolved_imap_host: endpoints.imap_host,
                    resolved_imap_port: endpoints.imap_port,
                    resolved_imap_tls_mode: endpoints.imap_tls_mode,
                    resolved_smtp_host: endpoints.smtp_host,
                    resolved_smtp_port: endpoints.smtp_port,
                    resolved_smtp_tls_mode: endpoints.smtp_tls_mode,
                    folders: None,
                };
            }
        };
        imap.logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;

        // Step 4: SMTP connect (with optional TLS->STARTTLS preset fallback on connect failure)
        let s4 = Instant::now();
        let (mut smtp, resolved_smtp_port, resolved_smtp_tls_mode) = match self
            .connect_smtp_with_fallback(&endpoints, NetworkLogPurpose::MailSync)
            .await
        {
            Ok(connected) => {
                steps.push(ImapTestStepResult {
                    step: ImapTestStep::SmtpConnect,
                    ok: true,
                    latency_ms: s4.elapsed().as_millis() as u64,
                    error: None,
                });
                connected
            }
            Err(err) => {
                let sanitized = sanitize_secret_text(&err.to_string(), raw_password);
                steps.push(ImapTestStepResult {
                    step: ImapTestStep::SmtpConnect,
                    ok: false,
                    latency_ms: s4.elapsed().as_millis() as u64,
                    error: Some(sanitized.clone()),
                });
                return ImapConnectionTestResult {
                    ok: false,
                    steps,
                    failed_step: Some(ImapTestStep::SmtpConnect),
                    error: Some(sanitized),
                    is_google_auth_failure: false,
                    is_auth_failure: false,
                    supports_idle,
                    is_gmail_ext,
                    resolved_imap_host: endpoints.imap_host,
                    resolved_imap_port: endpoints.imap_port,
                    resolved_imap_tls_mode: endpoints.imap_tls_mode,
                    resolved_smtp_host: endpoints.smtp_host,
                    resolved_smtp_port: endpoints.smtp_port,
                    resolved_smtp_tls_mode: endpoints.smtp_tls_mode,
                    folders: Some(discovered_folders),
                };
            }
        };

        // Step 5: SMTP auth (NO mail sent — immediately QUIT after AUTH)
        let s5 = Instant::now();
        if let Err(err) = smtp
            .authenticate(
                &endpoints.username,
                &password,
                self.network_log.as_ref(),
                NetworkLogPurpose::MailSync,
            )
            .await
        {
            let sanitized = sanitize_secret_text(&err.to_string(), raw_password);
            let is_auth = err.is_auth_failure();
            steps.push(ImapTestStepResult {
                step: ImapTestStep::SmtpAuth,
                ok: false,
                latency_ms: s5.elapsed().as_millis() as u64,
                error: Some(sanitized.clone()),
            });
            smtp.quit(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                .await;
            return ImapConnectionTestResult {
                ok: false,
                steps,
                failed_step: Some(ImapTestStep::SmtpAuth),
                error: Some(sanitized),
                is_google_auth_failure: is_google && is_auth,
                is_auth_failure: is_auth,
                supports_idle,
                is_gmail_ext,
                resolved_imap_host: endpoints.imap_host,
                resolved_imap_port: endpoints.imap_port,
                resolved_imap_tls_mode: endpoints.imap_tls_mode,
                resolved_smtp_host: endpoints.smtp_host,
                resolved_smtp_port,
                resolved_smtp_tls_mode,
                folders: Some(discovered_folders),
            };
        }
        steps.push(ImapTestStepResult {
            step: ImapTestStep::SmtpAuth,
            ok: true,
            latency_ms: s5.elapsed().as_millis() as u64,
            error: None,
        });
        smtp.quit(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;

        ImapConnectionTestResult {
            ok: true,
            steps,
            failed_step: None,
            error: None,
            is_google_auth_failure: false,
            is_auth_failure: false,
            supports_idle,
            is_gmail_ext,
            resolved_imap_host: endpoints.imap_host,
            resolved_imap_port: endpoints.imap_port,
            resolved_imap_tls_mode: endpoints.imap_tls_mode,
            resolved_smtp_host: endpoints.smtp_host,
            resolved_smtp_port,
            resolved_smtp_tls_mode,
            folders: Some(discovered_folders),
        }
    }

    /// Lightweight health probe for an already-configured IMAP account.
    pub async fn check_connection(&self, account: &Account) -> Result<Option<String>> {
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSync)
            .await?;
        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;
        Ok(Some(account.email.clone()))
    }

    /// Full or incremental IMAP sync returning fetched threads and updated `UIDVALIDITY:UIDNEXT` cursor.
    pub async fn sync_detailed(&self, account: &Account) -> Result<ImapSyncDetails> {
        let mut collected = Vec::new();
        let mut collect = |batch: Vec<FetchedThread>| -> Result<()> {
            collected.extend(batch);
            Ok(())
        };
        let mut details = self.sync_progressive(account, &mut collect).await?;
        details.fetched_threads = collected;
        Ok(details)
    }

    /// Progressive IMAP sync handing batches of `FetchedThread`s to `on_batch` as they arrive.
    pub async fn sync_progressive<F>(
        &self,
        account: &Account,
        on_batch: &mut F,
    ) -> Result<ImapSyncDetails>
    where
        F: FnMut(Vec<FetchedThread>) -> Result<()> + Send,
    {
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSync)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);
        // Strictly capability-gated: only use `X-GM-THRID`, `X-GM-MSGID`, `X-GM-LABELS`,
        // and `X-GM-RAW` when the server explicitly advertises `X-GM-EXT-1`.
        let gmail_mode = session.is_gmail_ext();

        let mut cursor = ImapSyncCursor::parse_or_empty(account.sync_cursor.as_deref());
        let mut folders_to_sync: Vec<(String, usize)> = Vec::new();
        folders_to_sync.push((special.inbox.clone(), self.config.initial_sync_max_threads));
        if let Some(junk) = &special.junk {
            if self.config.spam_sync_max_threads > 0 && !junk.eq_ignore_ascii_case(&special.inbox) {
                folders_to_sync.push((junk.clone(), self.config.spam_sync_max_threads));
            }
        }
        if let Some(sent) = &special.sent {
            if !sent.eq_ignore_ascii_case(&special.inbox) {
                let sent_cap = self.config.sent_sync_max_threads;
                if sent_cap > 0 {
                    folders_to_sync.push((sent.clone(), sent_cap));
                }
            }
        }
        if let Some(trash) = &special.trash {
            if !trash.eq_ignore_ascii_case(&special.inbox) {
                let trash_cap = self.config.spam_sync_max_threads.min(25);
                if trash_cap > 0 {
                    folders_to_sync.push((trash.clone(), trash_cap));
                }
            }
        }

        let mut all_raw_messages: Vec<(String, u32, FetchedImapMessage)> = Vec::new();

        for (folder_name, max_initial) in folders_to_sync {
            let selected = match session
                .select(
                    &folder_name,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
            {
                Ok(sel) => sel,
                Err(ImapProtoError::NotFound(_)) => continue,
                Err(err) => return Err(err.into_hearth_error()),
            };

            let prev_cursor = cursor.get(&folder_name);
            let uids_to_fetch = match prev_cursor {
                Some(prev) if prev.uid_validity == selected.uid_validity && prev.uid_next > 0 => {
                    if selected.uid_next > prev.uid_next || selected.uid_next == 0 {
                        let criteria = format!("UID {}:*", prev.uid_next);
                        let mut found = session
                            .uid_search(
                                &criteria,
                                self.network_log.as_ref(),
                                NetworkLogPurpose::MailSync,
                            )
                            .await
                            .map_err(ImapProtoError::into_hearth_error)?;
                        // RFC 3501 `UID n:*` always includes the highest UID even if < n; filter strictly!
                        found.retain(|&u| u >= prev.uid_next);
                        found
                    } else {
                        Vec::new()
                    }
                }
                _ => {
                    // Initial sync or UIDVALIDITY reset: fetch newest `max_initial` UIDs.
                    let mut all_uids = session
                        .uid_search(
                            "ALL",
                            self.network_log.as_ref(),
                            NetworkLogPurpose::MailSync,
                        )
                        .await
                        .map_err(ImapProtoError::into_hearth_error)?;
                    if all_uids.len() > max_initial {
                        let start = all_uids.len() - max_initial;
                        all_uids = all_uids.split_off(start);
                    }
                    all_uids
                }
            };

            let mut max_seen_uid = 0u32;
            let mut folder_messages: Vec<FetchedImapMessage> = Vec::new();
            if !uids_to_fetch.is_empty() {
                for chunk in uids_to_fetch.chunks(25) {
                    let fetched = session
                        .uid_fetch_messages(
                            chunk,
                            gmail_mode,
                            self.network_log.as_ref(),
                            NetworkLogPurpose::MailSync,
                        )
                        .await
                        .map_err(ImapProtoError::into_hearth_error)?;
                    for msg in fetched {
                        max_seen_uid = max_seen_uid.max(msg.uid);
                        folder_messages.push(msg);
                    }
                }
            }

            // AC 8: When `X-GM-EXT-1` is advertised on INBOX and `X-GM-LABELS` did not already
            // carry Gmail category labels, fall back to 5 batched `UID SEARCH X-GM-RAW "category:<name>"`
            // queries (never per message). `NO`/`BAD` responses are ignored gracefully.
            if gmail_mode
                && folder_name.eq_ignore_ascii_case(&special.inbox)
                && !folder_messages.is_empty()
            {
                let has_category_from_labels = folder_messages.iter().any(|msg| {
                    msg.x_gm_labels.as_deref().is_some_and(|labels| {
                        labels
                            .iter()
                            .filter_map(|raw| gmail_xgm_label_to_hearth(raw))
                            .any(|mapped| is_canonical_gmail_category_label(&mapped))
                    })
                });

                if !has_category_from_labels {
                    let mut uid_categories: HashMap<u32, Vec<&'static str>> = HashMap::new();
                    for &(raw_cat, canonical_label) in GMAIL_IMAP_CATEGORY_QUERIES {
                        let query = format!("category:{raw_cat}");
                        match session
                            .uid_search_gmail_raw(
                                &query,
                                self.network_log.as_ref(),
                                NetworkLogPurpose::MailSync,
                            )
                            .await
                            .map_err(ImapProtoError::into_hearth_error)?
                        {
                            Some(matching_uids) => {
                                for uid in matching_uids {
                                    let entry = uid_categories.entry(uid).or_default();
                                    if !entry.contains(&canonical_label) {
                                        entry.push(canonical_label);
                                    }
                                }
                            }
                            None => {
                                // Server returned NO/BAD to X-GM-RAW: stop issuing further X-GM-RAW
                                // queries and fall back cleanly to local classification.
                                break;
                            }
                        }
                    }

                    if !uid_categories.is_empty() {
                        for msg in &mut folder_messages {
                            if let Some(cats) = uid_categories.get(&msg.uid) {
                                let labels = msg.x_gm_labels.get_or_insert_with(Vec::new);
                                for &cat in cats {
                                    if !labels.iter().any(|existing| existing == cat) {
                                        labels.push(cat.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }

            for msg in folder_messages {
                all_raw_messages.push((folder_name.clone(), selected.uid_validity, msg));
            }

            let next_uid = selected
                .uid_next
                .max(max_seen_uid.saturating_add(1))
                .max(1);
            cursor.set(
                folder_name,
                FolderCursor {
                    uid_validity: selected.uid_validity,
                    uid_next: next_uid,
                },
            );
        }

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;

        let mut fetched_threads =
            self.build_fetched_threads(account, &special, gmail_mode, all_raw_messages);

        // Sort newest threads first for progressive inbox fill.
        fetched_threads.sort_by_key(|a| std::cmp::Reverse(a.thread.last_message_at));

        // Enforce per-bucket caps on first sync (Inbox/other vs Spam vs Sent-only) so
        // Sent's 500-message initial cap does not truncate Inbox or vice versa.
        if account.sync_cursor.is_none() {
            let mut non_spam_count = 0usize;
            let mut spam_count = 0usize;
            let mut sent_only_count = 0usize;
            fetched_threads.retain(|ft| {
                let is_spam = ft
                    .thread
                    .label_ids
                    .iter()
                    .any(|l| l == GMAIL_SPAM_LABEL);
                let has_sent = ft.thread.label_ids.iter().any(|l| l == "SENT");
                let has_inbox = ft.thread.label_ids.iter().any(|l| l == "INBOX");
                if is_spam {
                    spam_count += 1;
                    spam_count <= self.config.spam_sync_max_threads
                } else if has_sent && !has_inbox {
                    sent_only_count += 1;
                    sent_only_count <= self.config.sent_sync_max_threads
                } else {
                    non_spam_count += 1;
                    non_spam_count <= self.config.initial_sync_max_threads
                }
            });
        }

        let threads_upserted = fetched_threads.len();
        let messages_upserted: usize = fetched_threads.iter().map(|ft| ft.messages.len()).sum();
        let gmail_categories_synced = fetched_threads.iter().any(|ft| {
            ft.thread
                .label_ids
                .iter()
                .any(|l| is_canonical_gmail_category_label(l))
        });

        let batch_size = self.config.initial_sync_batch_size.max(1);
        let mut iter = fetched_threads.into_iter();
        loop {
            let batch: Vec<FetchedThread> = iter.by_ref().take(batch_size).collect();
            if batch.is_empty() {
                break;
            }
            on_batch(batch)?;
        }

        let result = SyncResult {
            account_id: account.id.clone(),
            new_sync_cursor: Some(cursor.to_json_string()),
            threads_upserted,
            messages_upserted,
            synced_at: Utc::now(),
        };

        Ok(ImapSyncDetails {
            result,
            fetched_threads: Vec::new(),
            deleted_thread_ids: Vec::new(),
            gmail_ext_supported: gmail_mode,
            gmail_categories_synced,
        })
    }

    /// Performs a one-time 30-day Sent backfill on the account's discovered Sent folder (capped at
    /// [`SENT_BACKFILL_MAX_THREADS`] newest messages/threads), returning all fetched threads.
    ///
    /// Ignores any existing Sent UID cursor in `account.sync_cursor` so already-synced accounts
    /// still backfill older Sent messages from the last 30 days.
    pub async fn backfill_sent_threads(&self, account: &Account) -> Result<Vec<FetchedThread>> {
        let mut collected = Vec::new();
        let mut collect = |batch: Vec<FetchedThread>| -> Result<()> {
            collected.extend(batch);
            Ok(())
        };
        let _ = self
            .backfill_sent_threads_progressive(account, &mut collect)
            .await?;
        Ok(collected)
    }

    /// Progressive variant of [`Self::backfill_sent_threads`] handing batches of `FetchedThread`s
    /// to `on_batch` as they are built.
    ///
    /// Returns `Err` cleanly on auth, network, or protocol failure so callers do not mark the
    /// one-time backfill complete and retry on the next launch.
    pub async fn backfill_sent_threads_progressive<F>(
        &self,
        account: &Account,
        on_batch: &mut F,
    ) -> Result<ImapSentBackfillResult>
    where
        F: FnMut(Vec<FetchedThread>) -> Result<()> + Send,
    {
        self.backfill_sent_threads_progressive_with_limits(
            account,
            SENT_BACKFILL_DAYS,
            SENT_BACKFILL_MAX_THREADS,
            on_batch,
        )
        .await
    }

    /// Configurable variant of [`Self::backfill_sent_threads_progressive`] allowing explicit
    /// lookback `days` and `max_threads` cap.
    pub async fn backfill_sent_threads_progressive_with_limits<F>(
        &self,
        account: &Account,
        days: u32,
        max_threads: usize,
        on_batch: &mut F,
    ) -> Result<ImapSentBackfillResult>
    where
        F: FnMut(Vec<FetchedThread>) -> Result<()> + Send,
    {
        if max_threads == 0 {
            return Ok(ImapSentBackfillResult {
                account_id: account.id.clone(),
                sent_folder: None,
                threads_fetched: 0,
                messages_fetched: 0,
                completed_at: Utc::now(),
            });
        }

        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSync)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);
        let gmail_mode = session.is_gmail_ext();

        let Some(sent_folder) = special.sent.clone() else {
            session
                .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                .await;
            return Ok(ImapSentBackfillResult {
                account_id: account.id.clone(),
                sent_folder: None,
                threads_fetched: 0,
                messages_fetched: 0,
                completed_at: Utc::now(),
            });
        };

        let selected = match session
            .select(
                &sent_folder,
                self.network_log.as_ref(),
                NetworkLogPurpose::MailSync,
            )
            .await
        {
            Ok(sel) => sel,
            Err(ImapProtoError::NotFound(_)) => {
                session
                    .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                    .await;
                return Ok(ImapSentBackfillResult {
                    account_id: account.id.clone(),
                    sent_folder: None,
                    threads_fetched: 0,
                    messages_fetched: 0,
                    completed_at: Utc::now(),
                });
            }
            Err(err) => return Err(err.into_hearth_error()),
        };

        let cutoff_dt = Utc::now() - ChronoDuration::days(i64::from(days.max(1)));
        let since_criteria = format!("SINCE {}", format_imap_search_date(cutoff_dt));
        let mut used_all_fallback = false;
        let mut uids = match session
            .uid_search(
                &since_criteria,
                self.network_log.as_ref(),
                NetworkLogPurpose::MailSync,
            )
            .await
        {
            Ok(found) => found,
            Err(ImapProtoError::Protocol(_)) => {
                used_all_fallback = true;
                session
                    .uid_search(
                        "ALL",
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailSync,
                    )
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?
            }
            Err(err) => return Err(err.into_hearth_error()),
        };

        uids.sort_unstable();
        uids.dedup();
        if uids.len() > max_threads {
            let start = uids.len() - max_threads;
            uids = uids.split_off(start);
        }

        let mut all_raw_messages: Vec<(String, u32, FetchedImapMessage)> =
            Vec::with_capacity(uids.len());
        if !uids.is_empty() {
            for chunk in uids.chunks(25) {
                let fetched = session
                    .uid_fetch_messages(
                        chunk,
                        gmail_mode,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailSync,
                    )
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;
                for msg in fetched {
                    all_raw_messages.push((sent_folder.clone(), selected.uid_validity, msg));
                }
            }
        }

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;

        let mut fetched_threads =
            self.build_fetched_threads(account, &special, gmail_mode, all_raw_messages);

        if used_all_fallback {
            fetched_threads.retain(|ft| ft.thread.last_message_at >= cutoff_dt);
        }

        fetched_threads.sort_by_key(|a| std::cmp::Reverse(a.thread.last_message_at));
        if fetched_threads.len() > max_threads {
            fetched_threads.truncate(max_threads);
        }

        let threads_fetched = fetched_threads.len();
        let messages_fetched: usize = fetched_threads.iter().map(|ft| ft.messages.len()).sum();

        let batch_size = self.config.initial_sync_batch_size.max(1);
        let mut iter = fetched_threads.into_iter();
        loop {
            let batch: Vec<FetchedThread> = iter.by_ref().take(batch_size).collect();
            if batch.is_empty() {
                break;
            }
            on_batch(batch)?;
        }

        Ok(ImapSentBackfillResult {
            account_id: account.id.clone(),
            sent_folder: Some(sent_folder),
            threads_fetched,
            messages_fetched,
            completed_at: Utc::now(),
        })
    }

    /// Sends a user-confirmed message over TLS/STARTTLS SMTP, enforcing `UserInitiatedSend`
    /// and guaranteeing Sent-folder deduplication (appears exactly once in Sent — AC 8, AC 14).
    pub async fn send_message_with_idempotency(
        &self,
        account: &Account,
        req: &UserInitiatedSend,
        idempotency_key: Option<&str>,
    ) -> Result<SendResult> {
        if !req.is_user_confirmed() {
            return Err(HearthError::ExplicitSendConfirmationRequired);
        }

        let (endpoints, password, raw_secret) = self.load_credentials_and_check_guard(account)?;
        let built = build_outbound_rfc822(account, req, idempotency_key)?;

        let (mut smtp, _port, _mode) = self
            .connect_smtp_with_fallback(&endpoints, NetworkLogPurpose::MailSend)
            .await
            .map_err(|e| self.handle_smtp_error(account, e, &raw_secret))?;

        if let Err(err) = smtp
            .authenticate(
                &endpoints.username,
                &password,
                self.network_log.as_ref(),
                NetworkLogPurpose::MailSend,
            )
            .await
        {
            smtp.quit(self.network_log.as_ref(), NetworkLogPurpose::MailSend)
                .await;
            return Err(self.handle_smtp_error(account, err, &raw_secret));
        }

        let send_res = smtp
            .send_mail(
                &built.envelope_from,
                &built.envelope_recipients,
                &built.raw_bytes,
                self.network_log.as_ref(),
            )
            .await;
        smtp.quit(self.network_log.as_ref(), NetworkLogPurpose::MailSend)
            .await;

        if let Err(err) = send_res {
            return Err(self.handle_smtp_error(account, err, &raw_secret));
        }

        // Sent-folder deduplication (AC 8):
        // Gmail automatically copies SMTP-sent mail into `[Gmail]/Sent Mail`.
        // For iCloud, Fastmail, Yahoo, and Other IMAP, check Sent by `Message-ID` and `APPEND`
        // ONLY if the server did not already save a copy.
        if !endpoints.auto_saves_sent() {
            let _ = self
                .ensure_sent_copy_once(account, &built.message_id, &built.raw_bytes)
                .await;
        }

        let provider_thread_id = req
            .thread_id
            .as_deref()
            .map(|tid| strip_account_prefix(&account.id, tid).to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                let canon = canonicalize_message_id(&built.message_id)
                    .unwrap_or_else(|| built.message_id.clone());
                generic_thread_id_from_root(&canon)
            });

        Ok(SendResult {
            provider_message_id: built.message_id,
            provider_thread_id,
            sent_at: built.sent_at,
        })
    }

    /// Checks whether a message with the deterministic `Message-ID` derived from `idempotency_key`
    /// already exists in the account's Sent folder.
    pub async fn check_sent_by_idempotency_key(
        &self,
        account: &Account,
        idempotency_key: &str,
    ) -> Result<Option<String>> {
        let key = idempotency_key.trim();
        if key.is_empty() {
            return Err(HearthError::Config(
                "idempotency_key cannot be empty".to_string(),
            ));
        }
        let msg_id = deterministic_message_id(&account.email, key);
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSync)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);

        let found = if let Some(sent_folder) = special.sent.as_deref() {
            if session
                .select(
                    sent_folder,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .is_ok()
            {
                let criteria = format!("HEADER Message-ID {}", quote_imap_string(&msg_id));
                let uids = session
                    .uid_search(
                        &criteria,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailSync,
                    )
                    .await
                    .unwrap_or_default();
                !uids.is_empty()
            } else {
                false
            }
        } else {
            false
        };

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;

        Ok(found.then_some(msg_id))
    }

    /// Lists MIME attachment parts on demand for a message fetched over IMAP.
    pub async fn list_attachments(
        &self,
        account: &Account,
        provider_message_id: &str,
    ) -> Result<Vec<AttachmentInfo>> {
        let raw = self
            .fetch_raw_message_bytes(account, provider_message_id)
            .await?;
        let parts = parse_raw_attachments(&raw);
        Ok(parts.into_iter().map(|p| p.info).collect())
    }

    /// Downloads and decodes the raw bytes of a specific MIME attachment `part_id` on demand.
    pub async fn download_attachment(
        &self,
        account: &Account,
        provider_message_id: &str,
        part_id: &str,
    ) -> Result<Vec<u8>> {
        let raw = self
            .fetch_raw_message_bytes(account, provider_message_id)
            .await?;
        let parts = parse_raw_attachments(&raw);
        parts
            .into_iter()
            .find(|p| p.info.part_id == part_id)
            .map(|p| p.bytes)
            .ok_or_else(|| HearthError::NotFound(format!("Attachment part '{part_id}' not found")))
    }

    /// Fetches inline MIME parts carrying matching `Content-ID` headers from a single IMAP message.
    pub async fn fetch_inline_cid_parts(
        &self,
        account: &Account,
        provider_message_id: &str,
        requested_cids: &[String],
        max_part_bytes: usize,
        max_total_bytes: usize,
    ) -> Result<Vec<ParsedAttachment>> {
        let wanted: Option<HashSet<String>> = if requested_cids.is_empty() {
            None
        } else {
            let set: HashSet<String> = requested_cids
                .iter()
                .filter_map(|c| normalize_content_id(c))
                .map(|c| c.to_ascii_lowercase())
                .collect();
            if set.is_empty() {
                return Ok(Vec::new());
            }
            Some(set)
        };

        let raw = self
            .fetch_raw_message_bytes(account, provider_message_id)
            .await?;
        let parts = parse_raw_inline_cid_parts(&raw);
        let mut seen = HashSet::new();
        let mut total_bytes = 0usize;
        let mut out = Vec::new();
        for part in parts {
            let Some(cid) = part.info.content_id.as_deref() else {
                continue;
            };
            let lower = cid.to_ascii_lowercase();
            if wanted.as_ref().is_some_and(|set| !set.contains(&lower)) {
                continue;
            }
            if part.bytes.is_empty() || part.bytes.len() > max_part_bytes {
                continue;
            }
            if total_bytes.saturating_add(part.bytes.len()) > max_total_bytes {
                continue;
            }
            if seen.insert(lower) {
                total_bytes += part.bytes.len();
                out.push(part);
            }
        }
        Ok(out)
    }

    /// Maintains a single IDLE connection for `account` (enforcing max 1 IDLE connection per
    /// account), reconnecting with exponential backoff on server drops and stopping immediately
    /// on auth revocation (AC 11, AC 12).
    pub async fn watch_idle(
        &self,
        account: &Account,
        on_change: mpsc::Sender<String>,
        mut cancel: watch::Receiver<bool>,
    ) -> Result<()> {
        let _idle_permit = self.limiter.acquire_idle(&account.id).await?;
        let mut backoff = self.config.idle_reconnect_base_backoff;

        loop {
            if *cancel.borrow() {
                return Ok(());
            }

            let (endpoints, password, raw_secret) =
                self.load_credentials_and_check_guard(account)?;

            let connect_res = ImapSession::connect(
                &endpoints.imap_host,
                endpoints.imap_port,
                endpoints.imap_tls_mode,
                &self.tls,
                self.config.request_timeout,
                self.network_log.as_ref(),
                NetworkLogPurpose::MailSync,
            )
            .await;

            let mut session = match connect_res {
                Ok(s) => s,
                Err(_) => {
                    if wait_backoff_or_cancel(backoff, &mut cancel).await {
                        return Ok(());
                    }
                    backoff = (backoff * 2).min(self.config.idle_reconnect_max_backoff);
                    continue;
                }
            };

            if let Err(err) = session
                .login(
                    &endpoints.username,
                    &password,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
            {
                if err.is_auth_failure() {
                    return Err(self.record_auth_failure(account, &err.to_string(), &raw_secret));
                }
                if wait_backoff_or_cancel(backoff, &mut cancel).await {
                    return Ok(());
                }
                backoff = (backoff * 2).min(self.config.idle_reconnect_max_backoff);
                continue;
            }

            if !session.supports_idle() {
                session
                    .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                    .await;
                return Err(HearthError::Unsupported(
                    "IMAP server does not advertise IDLE capability; polling safety net will handle sync"
                        .to_string(),
                ));
            }

            if session
                .select(
                    "INBOX",
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .is_err()
            {
                if wait_backoff_or_cancel(backoff, &mut cancel).await {
                    return Ok(());
                }
                backoff = (backoff * 2).min(self.config.idle_reconnect_max_backoff);
                continue;
            }

            // Connected and idling cleanly — reset backoff.
            backoff = self.config.idle_reconnect_base_backoff;

            loop {
                match session
                    .idle_once(
                        self.config.idle_refresh_interval,
                        &mut cancel,
                        self.network_log.as_ref(),
                    )
                    .await
                {
                    Ok(IdleOutcome::MailboxChanged) => {
                        if on_change.send(account.id.clone()).await.is_err() {
                            session
                                .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                                .await;
                            return Ok(());
                        }
                    }
                    Ok(IdleOutcome::Refresh) => {
                        // RFC 2177 keepalive refresh: stay on the same session and re-enter IDLE.
                        continue;
                    }
                    Ok(IdleOutcome::Cancelled) => {
                        session
                            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                            .await;
                        return Ok(());
                    }
                    Ok(IdleOutcome::Disconnected(_)) | Err(_) => {
                        // Server closed session (e.g. Gmail 24h timeout or network drop):
                        // break inner loop to reconnect with exponential backoff (AC 12).
                        break;
                    }
                }
            }

            if wait_backoff_or_cancel(backoff, &mut cancel).await {
                return Ok(());
            }
            backoff = (backoff * 2).min(self.config.idle_reconnect_max_backoff);
        }
    }

    async fn ensure_sent_copy_once(
        &self,
        account: &Account,
        message_id: &str,
        raw_bytes: &[u8],
    ) -> Result<()> {
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSend)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSend)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);

        if let Some(sent_folder) = special.sent.as_deref() {
            if session
                .select(
                    sent_folder,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSend,
                )
                .await
                .is_ok()
            {
                let criteria = format!("HEADER Message-ID {}", quote_imap_string(message_id));
                let existing = session
                    .uid_search(
                        &criteria,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailSend,
                    )
                    .await
                    .unwrap_or_default();
                if existing.is_empty() {
                    let _ = session
                        .append(
                            sent_folder,
                            &["\\Seen"],
                            raw_bytes,
                            self.network_log.as_ref(),
                            NetworkLogPurpose::MailSend,
                        )
                        .await;
                }
            }
        }

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSend)
            .await;
        Ok(())
    }

    async fn fetch_raw_message_bytes(
        &self,
        account: &Account,
        provider_message_id: &str,
    ) -> Result<Vec<u8>> {
        let clean_mid = strip_account_prefix(&account.id, provider_message_id);
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSync)
            .await?;
        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);
        let gmail_mode = session.is_gmail_ext();

        // 1. Check in-memory locator cache first.
        let cached = self.get_cached_locator(&account.id, clean_mid);
        if let Some(loc) = cached {
            if session
                .select(
                    &loc.folder,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .is_ok()
            {
                if let Ok(mut msgs) = session
                    .uid_fetch_messages(
                        &[loc.uid],
                        gmail_mode,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailSync,
                    )
                    .await
                {
                    if let Some(msg) = msgs.pop() {
                        session
                            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                            .await;
                        return Ok(msg.raw_rfc822);
                    }
                }
            }
        }

        // 2. Check DB message headers_json for stored IMAP locator or Message-ID.
        if let Some(loc) = self.load_locator_from_db(&account.id, clean_mid)? {
            if session
                .select(
                    &loc.folder,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .is_ok()
            {
                if let Ok(mut msgs) = session
                    .uid_fetch_messages(
                        &[loc.uid],
                        gmail_mode,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailSync,
                    )
                    .await
                {
                    if let Some(msg) = msgs.pop() {
                        session
                            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                            .await;
                        return Ok(msg.raw_rfc822);
                    }
                }
            }
        }

        // 3. Fallback search across folders by Gmail X-GM-MSGID or Message-ID header.
        let mut search_folders = vec![special.inbox.clone()];
        if let Some(all) = &special.all_mail {
            search_folders.push(all.clone());
        }
        if let Some(archive) = &special.archive {
            search_folders.push(archive.clone());
        }
        if let Some(sent) = &special.sent {
            search_folders.push(sent.clone());
        }
        if let Some(junk) = &special.junk {
            search_folders.push(junk.clone());
        }
        if let Some(trash) = &special.trash {
            search_folders.push(trash.clone());
        }

        let criteria = if gmail_mode {
            api_hex_to_gmail_thrid(clean_mid)
                .map(|msgid| format!("X-GM-MSGID {msgid}"))
                .unwrap_or_else(|| format!("HEADER Message-ID {}", quote_imap_string(clean_mid)))
        } else {
            format!("HEADER Message-ID {}", quote_imap_string(clean_mid))
        };

        for folder in search_folders {
            if session
                .select(
                    &folder,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .is_err()
            {
                continue;
            }
            if let Ok(uids) = session
                .uid_search(
                    &criteria,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
            {
                if let Some(&uid) = uids.first() {
                    if let Ok(mut msgs) = session
                        .uid_fetch_messages(
                            &[uid],
                            gmail_mode,
                            self.network_log.as_ref(),
                            NetworkLogPurpose::MailSync,
                        )
                        .await
                    {
                        if let Some(msg) = msgs.pop() {
                            session
                                .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
                                .await;
                            return Ok(msg.raw_rfc822);
                        }
                    }
                }
            }
        }

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;
        Err(HearthError::NotFound(format!(
            "IMAP message '{clean_mid}' not found"
        )))
    }

    async fn connect_smtp_with_fallback(
        &self,
        endpoints: &ResolvedEndpoints,
        purpose: NetworkLogPurpose,
    ) -> std::result::Result<(SmtpSession, u16, ImapTlsMode), SmtpProtoError> {
        match SmtpSession::connect(
            &endpoints.smtp_host,
            endpoints.smtp_port,
            endpoints.smtp_tls_mode,
            &self.tls,
            self.config.request_timeout,
            self.network_log.as_ref(),
            purpose,
        )
        .await
        {
            Ok(session) => Ok((session, endpoints.smtp_port, endpoints.smtp_tls_mode)),
            Err(primary_err) => {
                if let (Some(fb_port), Some(fb_mode)) =
                    (endpoints.smtp_fallback_port, endpoints.smtp_fallback_tls_mode)
                {
                    match SmtpSession::connect(
                        &endpoints.smtp_host,
                        fb_port,
                        fb_mode,
                        &self.tls,
                        self.config.request_timeout,
                        self.network_log.as_ref(),
                        purpose,
                    )
                    .await
                    {
                        Ok(session) => Ok((session, fb_port, fb_mode)),
                        Err(_) => Err(primary_err),
                    }
                } else {
                    Err(primary_err)
                }
            }
        }
    }

    fn load_credentials_and_check_guard(
        &self,
        account: &Account,
    ) -> Result<(ResolvedEndpoints, String, String)> {
        let now = Utc::now();
        // Check in-memory guard first.
        self.auth_guard.check_login_allowed_at(&account.id, now)?;

        // Check persisted SQLite reconnect state and rolling 10-minute auth failure cap (AC 11).
        let cfg = self
            .db
            .get_imap_account_config(&account.id)?
            .ok_or_else(|| {
                HearthError::Config(format!(
                    "IMAP account configuration not found for '{}'",
                    account.id
                ))
            })?;

        if cfg.reconnect_required {
            return Err(HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: cfg.reconnect_reason.unwrap_or_else(|| {
                    "Reconnect required: update your app password to resume syncing.".to_string()
                }),
            });
        }

        let recent_failures = self.db.imap_auth_attempts_in_window(
            &account.id,
            now,
            i64::try_from(self.config.auth_failure_window.as_secs())
                .unwrap_or(AUTH_FAILURE_WINDOW_SECS),
        )?;
        if recent_failures >= self.config.max_failed_auths_per_window {
            return Err(HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: "Reconnect required: too many failed login attempts in the last 10 minutes."
                    .to_string(),
            });
        }

        let secret_key = imap_password_secret_key(&account.id);
        let raw_secret = self
            .secrets
            .get_secret(&secret_key)?
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: format!(
                    "Missing app password in Keychain for account '{}'. Reconnect to continue.",
                    account.id
                ),
            })?;
        let normalized = normalize_app_password(&raw_secret);
        let endpoints = ResolvedEndpoints::from_account_config(&cfg);
        Ok((endpoints, normalized, raw_secret))
    }

    async fn open_authenticated_imap(
        &self,
        account: &Account,
        purpose: NetworkLogPurpose,
    ) -> Result<(
        tokio::sync::OwnedSemaphorePermit,
        ImapSession,
        ResolvedEndpoints,
        ImapAccountConfig,
    )> {
        let (endpoints, password, raw_secret) = self.load_credentials_and_check_guard(account)?;
        let cfg = self
            .db
            .get_imap_account_config(&account.id)?
            .ok_or_else(|| HearthError::NotFound(format!("imap config '{}' not found", account.id)))?;

        let permit = self.limiter.acquire_regular(&account.id).await?;
        let mut session = ImapSession::connect(
            &endpoints.imap_host,
            endpoints.imap_port,
            endpoints.imap_tls_mode,
            &self.tls,
            self.config.request_timeout,
            self.network_log.as_ref(),
            purpose,
        )
        .await
        .map_err(|e| sanitize_imap_error(e, &raw_secret))?;

        if let Err(err) = session
            .login(
                &endpoints.username,
                &password,
                self.network_log.as_ref(),
                purpose,
            )
            .await
        {
            if err.is_auth_failure() {
                return Err(self.record_auth_failure(account, &err.to_string(), &raw_secret));
            }
            return Err(sanitize_imap_error(err, &raw_secret));
        }

        Ok((permit, session, endpoints, cfg))
    }

    fn record_auth_failure(
        &self,
        account: &Account,
        raw_reason: &str,
        raw_secret: &str,
    ) -> HearthError {
        let sanitized = sanitize_secret_text(raw_reason, raw_secret);
        let now = Utc::now();
        self.auth_guard
            .record_auth_failure_at(&account.id, sanitized.clone(), now);
        let _ = self
            .db
            .mark_imap_auth_failure(&account.id, &sanitized, now);
        HearthError::AuthRequired {
            provider: "imap".to_string(),
            message: sanitized,
        }
    }

    fn handle_smtp_error(
        &self,
        account: &Account,
        err: SmtpProtoError,
        raw_secret: &str,
    ) -> HearthError {
        let sanitized = sanitize_secret_text(&err.to_string(), raw_secret);
        if err.is_auth_failure() {
            return self.record_auth_failure(account, &sanitized, raw_secret);
        }
        HearthError::Provider {
            provider: "imap".to_string(),
            message: sanitized,
        }
    }

    fn build_fetched_threads(
        &self,
        account: &Account,
        special: &SpecialFolders,
        gmail_mode: bool,
        raw_messages: Vec<(String, u32, FetchedImapMessage)>,
    ) -> Vec<FetchedThread> {
        if raw_messages.is_empty() {
            return Vec::new();
        }

        struct PreparedMsg {
            folder: String,
            uid_validity: u32,
            imap_msg: FetchedImapMessage,
            parsed: ParsedMimeMessage,
            provider_message_id: String,
            provider_thread_id: String,
            labels: Vec<String>,
            sent_at: DateTime<Utc>,
        }

        let now = Utc::now();
        let parsed_list: Vec<(String, u32, FetchedImapMessage, ParsedMimeMessage)> = raw_messages
            .into_iter()
            .map(|(folder, uid_validity, msg)| {
                let parsed = parse_raw_mime_message(&msg.raw_rfc822);
                (folder, uid_validity, msg, parsed)
            })
            .collect();

        // Compute generic IMAP thread IDs in batch for accurate multi-message References grouping.
        let generic_tids = if !gmail_mode {
            let inputs: Vec<HeaderThreadInput> = parsed_list
                .iter()
                .map(|(folder, uv, msg, parsed)| HeaderThreadInput {
                    message_id: parsed.message_id.clone(),
                    in_reply_to: parsed.in_reply_to.clone(),
                    references: parsed.references.clone(),
                    fallback_key: format!("{folder}:{uv}:{}", msg.uid),
                })
                .collect();
            assign_generic_thread_ids(&inputs)
        } else {
            Vec::new()
        };

        // Deduplicate messages that appear in multiple synced folders (e.g. INBOX and Sent)
        // both by `provider_message_id` (Gmail `X-GM-MSGID`) and by canonical RFC 5322 `Message-ID`
        // within the same thread (generic IMAP / fallback when `X-GM-MSGID` is absent).
        let mut by_provider_msg_id: BTreeMap<String, PreparedMsg> = BTreeMap::new();
        let mut by_rfc_msg_id: HashMap<(String, String), String> = HashMap::new();

        for (idx, (folder, uid_validity, imap_msg, parsed)) in parsed_list.into_iter().enumerate() {
            let provider_message_id = if gmail_mode {
                if let Some(gm_mid) = imap_msg.x_gm_msgid {
                    gmail_thrid_to_api_hex(gm_mid)
                } else {
                    format!("imap-{uid_validity}-{}", imap_msg.uid)
                }
            } else {
                format!(
                    "imap-{}-{}-{}",
                    folder_hash_short(&folder),
                    uid_validity,
                    imap_msg.uid
                )
            };

            let provider_thread_id = if gmail_mode {
                if let Some(gm_tid) = imap_msg.x_gm_thrid {
                    gmail_thrid_to_api_hex(gm_tid)
                } else {
                    let fallback = parsed
                        .message_id
                        .as_deref()
                        .and_then(canonicalize_message_id)
                        .unwrap_or_else(|| provider_message_id.clone());
                    generic_thread_id_from_root(&fallback)
                }
            } else {
                generic_tids[idx].clone()
            };

            let labels = derive_message_labels(
                &folder,
                special,
                &imap_msg.flags,
                imap_msg.x_gm_labels.as_deref(),
            );
            let sent_at = parsed
                .date
                .or_else(|| imap_msg.internal_date.as_deref().and_then(parse_date_header))
                .unwrap_or(now);

            let rfc_dedup_key = parsed
                .message_id
                .as_deref()
                .and_then(canonicalize_message_id)
                .map(|canon| (provider_thread_id.clone(), canon));
            let matched_id = if by_provider_msg_id.contains_key(&provider_message_id) {
                Some(provider_message_id.clone())
            } else {
                rfc_dedup_key
                    .as_ref()
                    .and_then(|k| by_rfc_msg_id.get(k).cloned())
            };

            if let Some(existing_id) = matched_id {
                if let Some(existing) = by_provider_msg_id.get_mut(&existing_id) {
                    for lbl in labels {
                        if !existing.labels.contains(&lbl) {
                            existing.labels.push(lbl);
                        }
                    }
                    // Prefer the INBOX copy's folder/UID locator when deduplicating across folders.
                    if !existing.folder.eq_ignore_ascii_case(&special.inbox)
                        && folder.eq_ignore_ascii_case(&special.inbox)
                    {
                        existing.folder = folder;
                        existing.uid_validity = uid_validity;
                        existing.imap_msg = imap_msg;
                    }
                }
            } else {
                if let Some(key) = rfc_dedup_key {
                    by_rfc_msg_id.insert(key, provider_message_id.clone());
                }
                by_provider_msg_id.insert(
                    provider_message_id.clone(),
                    PreparedMsg {
                        folder,
                        uid_validity,
                        imap_msg,
                        parsed,
                        provider_message_id,
                        provider_thread_id,
                        labels,
                        sent_at,
                    },
                );
            }
        }

        // Group prepared messages by `provider_thread_id`.
        let mut grouped: BTreeMap<String, Vec<PreparedMsg>> = BTreeMap::new();
        for prepared in by_provider_msg_id.into_values() {
            self.cache_locator(
                &account.id,
                &prepared.provider_message_id,
                MessageLocator {
                    folder: prepared.folder.clone(),
                    uid: prepared.imap_msg.uid,
                    message_id_header: prepared.parsed.message_id.clone(),
                    provider_thread_id: prepared.provider_thread_id.clone(),
                },
            );
            grouped
                .entry(prepared.provider_thread_id.clone())
                .or_default()
                .push(prepared);
        }

        let mut threads = Vec::with_capacity(grouped.len());
        for (provider_thread_id, mut group) in grouped {
            group.sort_by_key(|m| m.sent_at);
            let thread_id = format!("{}:{provider_thread_id}", account.id);
            let mut messages = Vec::with_capacity(group.len());
            let mut participants: Vec<EmailAddress> = Vec::new();
            let mut seen_participants: HashSet<String> = HashSet::new();
            let mut thread_label_ids: Vec<String> = Vec::new();
            let mut seen_labels: HashSet<String> = HashSet::new();
            let mut labels_out: Vec<Label> = Vec::new();

            let mut thread_subject = String::new();
            let mut thread_snippet = String::new();
            let mut last_message_at: Option<DateTime<Utc>> = None;

            for m in group {
                let is_unread = m.labels.iter().any(|l| l == "UNREAD");
                let is_draft = m.labels.iter().any(|l| l == "DRAFT");

                for lbl_id in &m.labels {
                    if seen_labels.insert(lbl_id.clone()) {
                        thread_label_ids.push(lbl_id.clone());
                        labels_out.push(Label {
                            id: format!("{}:{lbl_id}", account.id),
                            account_id: account.id.clone(),
                            provider_label_id: lbl_id.clone(),
                            name: lbl_id.clone(),
                            kind: classify_label_kind(lbl_id),
                            color: None,
                            created_at: now,
                        });
                    }
                }

                for addr in std::iter::once(&m.parsed.from)
                    .chain(m.parsed.to.iter())
                    .chain(m.parsed.cc.iter())
                {
                    let norm = addr.email.trim().to_ascii_lowercase();
                    if !norm.is_empty() && seen_participants.insert(norm) {
                        participants.push(addr.clone());
                    }
                }

                if thread_subject.is_empty() && !m.parsed.subject.is_empty() {
                    thread_subject = m.parsed.subject.clone();
                }
                if !m.parsed.snippet.is_empty() {
                    thread_snippet = m.parsed.snippet.clone();
                }
                if last_message_at.is_none_or(|prev| m.sent_at > prev) {
                    last_message_at = Some(m.sent_at);
                }

                let mut hdr_map = match m.parsed.headers_json {
                    Some(Value::Object(map)) => map,
                    _ => Map::new(),
                };
                hdr_map.insert(HEADER_IMAP_FOLDER.to_string(), Value::String(m.folder));
                hdr_map.insert(
                    HEADER_IMAP_UIDVALIDITY.to_string(),
                    Value::String(m.uid_validity.to_string()),
                );
                hdr_map.insert(
                    HEADER_IMAP_UID.to_string(),
                    Value::String(m.imap_msg.uid.to_string()),
                );
                if let Some(thrid) = m.imap_msg.x_gm_thrid {
                    hdr_map.insert(
                        HEADER_IMAP_GMAIL_THRID.to_string(),
                        Value::String(thrid.to_string()),
                    );
                }
                if let Some(msgid) = m.imap_msg.x_gm_msgid {
                    hdr_map.insert(
                        HEADER_IMAP_GMAIL_MSGID.to_string(),
                        Value::String(msgid.to_string()),
                    );
                }

                messages.push(Message {
                    id: format!("{}:{}", account.id, m.provider_message_id),
                    thread_id: thread_id.clone(),
                    account_id: account.id.clone(),
                    provider_message_id: m.provider_message_id,
                    from_addr: m.parsed.from,
                    to_addrs: m.parsed.to,
                    cc_addrs: m.parsed.cc,
                    bcc_addrs: m.parsed.bcc,
                    subject: m.parsed.subject,
                    snippet: m.parsed.snippet,
                    body_text: m.parsed.body_text,
                    body_html: m.parsed.body_html,
                    sent_at: m.sent_at,
                    is_unread,
                    is_draft,
                    has_attachments: !m.parsed.attachments.is_empty(),
                    headers_json: Some(Value::Object(hdr_map)),
                    label_ids: m.labels,
                    created_at: now,
                });
            }

            let is_unread = messages.iter().any(|m| m.is_unread);
            let is_starred = messages
                .iter()
                .any(|m| m.label_ids.iter().any(|l| l == "STARRED"));
            let is_trashed = !messages.is_empty()
                && messages
                    .iter()
                    .all(|m| m.label_ids.iter().any(|l| l == "TRASH"));
            let has_inbox = messages
                .iter()
                .any(|m| m.label_ids.iter().any(|l| l == "INBOX"));
            let has_spam = messages
                .iter()
                .any(|m| m.label_ids.iter().any(|l| l == GMAIL_SPAM_LABEL));
            let is_archived = !messages.is_empty() && !is_trashed && !has_inbox && !has_spam;
            let category_id = if has_spam && !is_trashed {
                Some(SPAM_CATEGORY_ID.to_string())
            } else {
                None
            };

            threads.push(FetchedThread {
                thread: Thread {
                    id: thread_id,
                    account_id: account.id.clone(),
                    provider_thread_id,
                    subject: thread_subject,
                    snippet: thread_snippet,
                    participants,
                    category_id,
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    is_unread,
                    is_starred,
                    is_archived,
                    is_trashed,
                    snoozed_until: None,
                    last_message_at: last_message_at.unwrap_or(now),
                    message_count: messages.len() as u32,
                    label_ids: thread_label_ids,
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    decision_signals: None,
                    created_at: now,
                    updated_at: now,
                },
                messages,
                labels: labels_out,
            });
        }

        threads
    }

    fn cache_locator(&self, account_id: &str, provider_message_id: &str, loc: MessageLocator) {
        if let Ok(mut map) = self.locators.lock() {
            let entry = map.entry(account_id.to_string()).or_default();
            let thread_list = entry
                .by_thread_id
                .entry(loc.provider_thread_id.clone())
                .or_default();
            if !thread_list.iter().any(|id| id == provider_message_id) {
                thread_list.push(provider_message_id.to_string());
            }
            entry
                .by_message_id
                .insert(provider_message_id.to_string(), loc);
        }
    }

    fn get_cached_locator(
        &self,
        account_id: &str,
        provider_message_id: &str,
    ) -> Option<MessageLocator> {
        self.locators
            .lock()
            .ok()?
            .get(account_id)?
            .by_message_id
            .get(provider_message_id)
            .cloned()
    }

    fn get_cached_thread_locators(
        &self,
        account_id: &str,
        provider_thread_id: &str,
    ) -> Vec<MessageLocator> {
        let Ok(map) = self.locators.lock() else {
            return Vec::new();
        };
        let Some(acct) = map.get(account_id) else {
            return Vec::new();
        };
        let Some(mids) = acct.by_thread_id.get(provider_thread_id) else {
            return Vec::new();
        };
        mids.iter()
            .filter_map(|mid| acct.by_message_id.get(mid).cloned())
            .collect()
    }

    fn load_locator_from_db(
        &self,
        account_id: &str,
        provider_message_id: &str,
    ) -> Result<Option<MessageLocator>> {
        self.db.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT m.headers_json, t.provider_thread_id
                 FROM messages m
                 JOIN threads t ON t.id = m.thread_id
                 WHERE m.account_id = ?1 AND (m.provider_message_id = ?2 OR m.id = ?3)
                 LIMIT 1",
            )?;
            let full_id = format!("{account_id}:{provider_message_id}");
            let mut rows = stmt.query(rusqlite::params![account_id, provider_message_id, full_id])?;
            if let Some(row) = rows.next()? {
                let hdr_str: Option<String> = row.get(0)?;
                let ptid: String = row.get(1)?;
                if let Some(loc) = parse_locator_from_headers_json(hdr_str.as_deref(), &ptid) {
                    return Ok(Some(loc));
                }
            }
            Ok(None)
        })
    }

    fn load_thread_locators_from_db(
        &self,
        account_id: &str,
        provider_thread_id: &str,
    ) -> Result<Vec<MessageLocator>> {
        self.db.with_connection(|conn| {
            let full_tid = format!("{account_id}:{provider_thread_id}");
            let mut stmt = conn.prepare(
                "SELECT m.headers_json
                 FROM messages m
                 JOIN threads t ON t.id = m.thread_id
                 WHERE m.account_id = ?1 AND (t.provider_thread_id = ?2 OR t.id = ?3)",
            )?;
            let rows = stmt.query_map(
                rusqlite::params![account_id, provider_thread_id, full_tid],
                |row| row.get::<_, Option<String>>(0),
            )?;
            let mut out = Vec::new();
            for row in rows {
                if let Some(loc) =
                    parse_locator_from_headers_json(row?.as_deref(), provider_thread_id)
                {
                    out.push(loc);
                }
            }
            Ok(out)
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn resolve_thread_uids_by_folder(
        &self,
        session: &mut ImapSession,
        account: &Account,
        special: &SpecialFolders,
        gmail_mode: bool,
        provider_thread_id: &str,
        preferred_folders: &[String],
        purpose: NetworkLogPurpose,
    ) -> Result<Vec<(String, Vec<u32>)>> {
        let mut results: Vec<(String, Vec<u32>)> = Vec::new();

        if gmail_mode {
            if let Some(thrid) = api_hex_to_gmail_thrid(provider_thread_id) {
                let criteria = format!("X-GM-THRID {thrid}");
                let mut candidates = preferred_folders.to_vec();
                for f in [
                    special.all_mail.clone(),
                    Some(special.inbox.clone()),
                    special.trash.clone(),
                    special.junk.clone(),
                    special.sent.clone(),
                ]
                .into_iter()
                .flatten()
                {
                    if !candidates.iter().any(|c| c.eq_ignore_ascii_case(&f)) {
                        candidates.push(f);
                    }
                }
                for folder in candidates {
                    match session
                        .select(&folder, self.network_log.as_ref(), purpose)
                        .await
                    {
                        Ok(_) => {}
                        Err(ImapProtoError::NotFound(_)) => continue,
                        Err(err) => return Err(err.into_hearth_error()),
                    }
                    let uids = session
                        .uid_search(&criteria, self.network_log.as_ref(), purpose)
                        .await
                        .map_err(ImapProtoError::into_hearth_error)?;
                    if !uids.is_empty() {
                        results.push((folder, uids));
                        break;
                    }
                }
                return Ok(results);
            }
        }

        // Generic IMAP mode: combine cached locators + DB locators and verify by folder or Message-ID.
        let mut locs = self.get_cached_thread_locators(&account.id, provider_thread_id);
        if locs.is_empty() {
            locs = self.load_thread_locators_from_db(&account.id, provider_thread_id)?;
        }

        let mut msg_ids: Vec<String> = locs
            .iter()
            .filter_map(|l| l.message_id_header.clone())
            .collect();
        msg_ids.sort();
        msg_ids.dedup();

        // Group cached UIDs by folder first, or search preferred folders by Message-ID header.
        if !msg_ids.is_empty() {
            let mut candidates = preferred_folders.to_vec();
            for loc in &locs {
                if !candidates
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case(&loc.folder))
                {
                    candidates.push(loc.folder.clone());
                }
            }
            for f in [
                Some(special.inbox.clone()),
                special.archive.clone(),
                special.all_mail.clone(),
                special.trash.clone(),
                special.junk.clone(),
                special.sent.clone(),
            ]
            .into_iter()
            .flatten()
            {
                if !candidates.iter().any(|c| c.eq_ignore_ascii_case(&f)) {
                    candidates.push(f);
                }
            }

            for folder in candidates {
                match session
                    .select(&folder, self.network_log.as_ref(), purpose)
                    .await
                {
                    Ok(_) => {}
                    Err(ImapProtoError::NotFound(_)) => continue,
                    Err(err) => return Err(err.into_hearth_error()),
                }
                let mut found_uids = Vec::new();
                for mid in &msg_ids {
                    let criteria = format!("HEADER Message-ID {}", quote_imap_string(mid));
                    let uids = session
                        .uid_search(&criteria, self.network_log.as_ref(), purpose)
                        .await
                        .map_err(ImapProtoError::into_hearth_error)?;
                    found_uids.extend(uids);
                }
                found_uids.sort_unstable();
                found_uids.dedup();
                if !found_uids.is_empty() {
                    results.push((folder, found_uids));
                }
            }
        }

        if results.is_empty() && !locs.is_empty() {
            let mut by_folder: BTreeMap<String, Vec<u32>> = BTreeMap::new();
            for loc in locs {
                by_folder.entry(loc.folder).or_default().push(loc.uid);
            }
            for (folder, mut uids) in by_folder {
                uids.sort_unstable();
                uids.dedup();
                results.push((folder, uids));
            }
        }

        Ok(results)
    }

    /// One-time idempotent archive repair (#121): scans the server's `INBOX` for any messages
    /// belonging to `archived_provider_thread_ids` and archives them on the server without ever
    /// pulling threads back into `INBOX` or deleting/trashing anything.
    ///
    /// Returns the number of distinct threads archived on the server.
    pub async fn repair_archived_threads(
        &self,
        account: &Account,
        archived_provider_thread_ids: &HashSet<String>,
    ) -> Result<usize> {
        if archived_provider_thread_ids.is_empty() {
            return Ok(0);
        }

        let (_permit, mut session, endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailMutation)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailMutation)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);
        let gmail_mode = endpoints.is_google() || session.is_gmail_ext();

        if !gmail_mode && special.archive.is_none() && special.all_mail.is_none() {
            session
                .logout(self.network_log.as_ref(), NetworkLogPurpose::MailMutation)
                .await;
            return Err(HearthError::Unsupported(
                "IMAP server has no Archive or All Mail folder for archive repair".to_string(),
            ));
        }

        let repair_res: Result<usize> = async {
            session
                .select(
                    &special.inbox,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailMutation,
                )
                .await
                .map_err(ImapProtoError::into_hearth_error)?;

            let inbox_uids = session
                .uid_search(
                    "ALL",
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailMutation,
                )
                .await
                .map_err(ImapProtoError::into_hearth_error)?;

            if inbox_uids.is_empty() {
                return Ok(0);
            }

            // Build lookup from canonical Message-ID -> provider_thread_id for generic IMAP mode.
            let mut msg_id_to_tid: HashMap<String, String> = HashMap::new();
            if !gmail_mode {
                for tid in archived_provider_thread_ids {
                    let mut locs = self.get_cached_thread_locators(&account.id, tid);
                    if locs.is_empty() {
                        locs = self.load_thread_locators_from_db(&account.id, tid)?;
                    }
                    for loc in locs {
                        if let Some(mid) = loc
                            .message_id_header
                            .as_deref()
                            .and_then(canonicalize_message_id)
                        {
                            msg_id_to_tid.insert(mid, tid.clone());
                        }
                    }
                }
            }

            let mut uids_to_archive: Vec<u32> = Vec::new();
            let mut repaired_threads: HashSet<String> = HashSet::new();

            for chunk in inbox_uids.chunks(100) {
                let metas = session
                    .uid_fetch_inbox_identities(
                        chunk,
                        gmail_mode,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailMutation,
                    )
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;

                if gmail_mode {
                    for msg in metas {
                        if let Some(thrid) = msg.x_gm_thrid {
                            let hex_tid = gmail_thrid_to_api_hex(thrid);
                            if archived_provider_thread_ids.contains(&hex_tid) {
                                uids_to_archive.push(msg.uid);
                                repaired_threads.insert(hex_tid);
                            }
                        }
                    }
                } else {
                    let parsed_headers: Vec<(u32, ParsedMimeMessage)> = metas
                        .into_iter()
                        .map(|m| (m.uid, parse_raw_mime_message(&m.raw_rfc822)))
                        .collect();
                    let inputs: Vec<HeaderThreadInput> = parsed_headers
                        .iter()
                        .map(|(uid, p)| HeaderThreadInput {
                            message_id: p.message_id.clone(),
                            in_reply_to: p.in_reply_to.clone(),
                            references: p.references.clone(),
                            fallback_key: format!("{}:{uid}", special.inbox),
                        })
                        .collect();
                    let computed_tids = assign_generic_thread_ids(&inputs);
                    for ((uid, parsed), computed_tid) in
                        parsed_headers.into_iter().zip(computed_tids)
                    {
                        let matched_tid = if archived_provider_thread_ids.contains(&computed_tid) {
                            Some(computed_tid)
                        } else {
                            parsed
                                .message_id
                                .as_deref()
                                .and_then(canonicalize_message_id)
                                .and_then(|canon| msg_id_to_tid.get(&canon).cloned())
                        };
                        if let Some(tid) = matched_tid {
                            uids_to_archive.push(uid);
                            repaired_threads.insert(tid);
                        }
                    }
                }
            }

            if !uids_to_archive.is_empty() {
                for chunk in uids_to_archive.chunks(50) {
                    if gmail_mode {
                        if let Some(all_mail) = special.all_mail.as_deref() {
                            session
                                .uid_move_or_copy_expunge(
                                    chunk,
                                    all_mail,
                                    self.network_log.as_ref(),
                                    NetworkLogPurpose::MailMutation,
                                )
                                .await
                                .map_err(ImapProtoError::into_hearth_error)?;
                        } else {
                            session
                                .uid_delete_and_expunge(
                                    chunk,
                                    self.network_log.as_ref(),
                                    NetworkLogPurpose::MailMutation,
                                )
                                .await
                                .map_err(ImapProtoError::into_hearth_error)?;
                        }
                    } else if let Some(dest) =
                        special.archive.as_deref().or(special.all_mail.as_deref())
                    {
                        session
                            .uid_move_or_copy_expunge(
                                chunk,
                                dest,
                                self.network_log.as_ref(),
                                NetworkLogPurpose::MailMutation,
                            )
                            .await
                            .map_err(ImapProtoError::into_hearth_error)?;
                    }
                }
            }

            Ok(repaired_threads.len())
        }
        .await;

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailMutation)
            .await;

        repair_res
    }
}

#[async_trait]
impl MailProvider for ImapProvider {
    fn id(&self) -> &str {
        "imap"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Imap
    }

    async fn sync(&self, account: &Account) -> Result<SyncResult> {
        let details = self.sync_detailed(account).await?;
        Ok(details.result)
    }

    async fn fetch_thread(
        &self,
        account: &Account,
        provider_thread_id: &str,
    ) -> Result<FetchedThread> {
        let tid = strip_account_prefix(&account.id, provider_thread_id);
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailSync)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);
        let gmail_mode = session.is_gmail_ext();

        let matches = self
            .resolve_thread_uids_by_folder(
                &mut session,
                account,
                &special,
                gmail_mode,
                tid,
                &[],
                NetworkLogPurpose::MailSync,
            )
            .await?;

        let mut raw_messages = Vec::new();
        for (folder, uids) in matches {
            let sel = session
                .select(
                    &folder,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .map_err(ImapProtoError::into_hearth_error)?;
            let fetched = session
                .uid_fetch_messages(
                    &uids,
                    gmail_mode,
                    self.network_log.as_ref(),
                    NetworkLogPurpose::MailSync,
                )
                .await
                .map_err(ImapProtoError::into_hearth_error)?;
            for msg in fetched {
                raw_messages.push((folder.clone(), sel.uid_validity, msg));
            }
        }

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailSync)
            .await;

        let threads = self.build_fetched_threads(account, &special, gmail_mode, raw_messages);
        threads
            .into_iter()
            .find(|ft| ft.thread.provider_thread_id == tid)
            .ok_or_else(|| HearthError::NotFound(format!("IMAP thread '{tid}' not found")))
    }

    async fn apply_op(&self, account: &Account, op: &Operation) -> Result<()> {
        // AC 9: Non-spam category moves and `needs_reply` toggles are strictly local and must
        // send ZERO IMAP commands.
        if matches!(op.kind, OpKind::SetNeedsReply)
            || (matches!(op.kind, OpKind::MoveCategory) && !is_move_to_spam_category(op))
        {
            return Ok(());
        }

        let provider_thread_id = resolve_provider_thread_id(account, op);
        let (_permit, mut session, _endpoints, _cfg) = self
            .open_authenticated_imap(account, NetworkLogPurpose::MailMutation)
            .await?;

        let mailboxes = session
            .list_mailboxes(self.network_log.as_ref(), NetworkLogPurpose::MailMutation)
            .await
            .map_err(ImapProtoError::into_hearth_error)?;
        let special = discover_special_folders(&mailboxes);
        let gmail_mode = session.is_gmail_ext();

        let preferred: Vec<String> = match op.kind {
            OpKind::Archive | OpKind::Snooze => {
                // Always search INBOX first so we move out of INBOX; falling back to
                // All Mail / Archive lets us detect an already-archived thread idempotently.
                let mut f = vec![special.inbox.clone()];
                if let Some(dest) = if gmail_mode {
                    special.all_mail.clone().or_else(|| special.archive.clone())
                } else {
                    special.archive.clone().or_else(|| special.all_mail.clone())
                } {
                    f.push(dest);
                }
                f
            }
            OpKind::Trash => {
                let mut f = vec![special.inbox.clone()];
                if let Some(all) = special.all_mail.clone() {
                    f.push(all);
                }
                if let Some(arch) = special.archive.clone() {
                    f.push(arch);
                }
                if let Some(trash) = special.trash.clone() {
                    f.push(trash);
                }
                f
            }
            OpKind::Untrash => {
                let mut f: Vec<String> = special.trash.clone().into_iter().collect();
                f.push(special.inbox.clone());
                if let Some(all) = special.all_mail.clone() {
                    f.push(all);
                }
                f
            }
            OpKind::MarkSpam => {
                let mut f = vec![special.inbox.clone()];
                if let Some(all) = special.all_mail.clone() {
                    f.push(all);
                }
                if let Some(junk) = special.junk.clone() {
                    f.push(junk);
                }
                f
            }
            OpKind::UnmarkSpam => {
                let mut f: Vec<String> = special.junk.clone().into_iter().collect();
                f.push(special.inbox.clone());
                if let Some(all) = special.all_mail.clone() {
                    f.push(all);
                }
                f
            }
            OpKind::Unarchive | OpKind::Unsnooze => {
                let mut f = Vec::new();
                if gmail_mode {
                    // Check INBOX first for idempotency, then All Mail to copy back to INBOX.
                    f.push(special.inbox.clone());
                    if let Some(all) = special.all_mail.clone() {
                        f.push(all);
                    }
                    if let Some(arch) = special.archive.clone() {
                        f.push(arch);
                    }
                } else {
                    if let Some(arch) = special.archive.clone() {
                        f.push(arch);
                    }
                    if let Some(all) = special.all_mail.clone() {
                        f.push(all);
                    }
                    f.push(special.inbox.clone());
                }
                f
            }
            _ if gmail_mode => special
                .all_mail
                .clone()
                .into_iter()
                .chain(std::iter::once(special.inbox.clone()))
                .collect(),
            _ => vec![special.inbox.clone()],
        };

        let located = self
            .resolve_thread_uids_by_folder(
                &mut session,
                account,
                &special,
                gmail_mode,
                &provider_thread_id,
                &preferred,
                NetworkLogPurpose::MailMutation,
            )
            .await?;

        if located.is_empty() {
            session
                .logout(self.network_log.as_ref(), NetworkLogPurpose::MailMutation)
                .await;
            return Err(HearthError::NotFound(format!(
                "IMAP thread '{provider_thread_id}' not found on server"
            )));
        }

        let op_result: Result<()> = async {
            for (folder, uids) in located {
                session
                    .select(
                        &folder,
                        self.network_log.as_ref(),
                        NetworkLogPurpose::MailMutation,
                    )
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;

                if gmail_mode {
                    apply_gmail_imap_op(
                        &mut session,
                        &folder,
                        &uids,
                        &special,
                        op,
                        self.network_log.as_ref(),
                    )
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;
                } else {
                    apply_generic_imap_op(
                        &mut session,
                        &folder,
                        &uids,
                        &special,
                        op,
                        self.network_log.as_ref(),
                    )
                    .await?;
                }
            }
            Ok(())
        }
        .await;

        session
            .logout(self.network_log.as_ref(), NetworkLogPurpose::MailMutation)
            .await;

        op_result
    }

    async fn send_message(
        &self,
        account: &Account,
        req: &UserInitiatedSend,
    ) -> Result<SendResult> {
        self.send_message_with_idempotency(account, req, None).await
    }
}

async fn apply_gmail_imap_op(
    session: &mut ImapSession,
    current_folder: &str,
    uids: &[u32],
    special: &SpecialFolders,
    op: &Operation,
    sink: &dyn NetworkLogSink,
) -> std::result::Result<(), ImapProtoError> {
    let p = NetworkLogPurpose::MailMutation;
    let in_inbox = current_folder.eq_ignore_ascii_case(&special.inbox)
        || current_folder.eq_ignore_ascii_case("INBOX");

    match &op.kind {
        OpKind::Archive | OpKind::Snooze => {
            if !in_inbox {
                // Thread was not found in INBOX (only in All Mail/Archive/etc.): already archived.
                Ok(())
            } else if let Some(all_mail) = special.all_mail.as_deref() {
                // Standard Gmail IMAP archive: UID MOVE from INBOX to [Gmail]/All Mail
                // atomically removes \Inbox while keeping the message in All Mail.
                session
                    .uid_move_or_copy_expunge(uids, all_mail, sink, p)
                    .await
            } else {
                // When [Gmail]/All Mail is hidden from IMAP, deleting + expunging from INBOX
                // removes the \Inbox label on Gmail IMAP.
                session.uid_delete_and_expunge(uids, sink, p).await
            }
        }
        OpKind::Unarchive | OpKind::Unsnooze => {
            if in_inbox {
                // Already in INBOX — idempotent no-op.
                Ok(())
            } else {
                // Copy from [Gmail]/All Mail (or Archive) back into INBOX, adding \Inbox cleanly.
                session.uid_copy(uids, &special.inbox, sink, p).await
            }
        }
        OpKind::MarkRead => {
            session
                .uid_store(uids, "+FLAGS.SILENT", &["\\Seen".to_string()], sink, p)
                .await
        }
        OpKind::MarkUnread => {
            session
                .uid_store(uids, "-FLAGS.SILENT", &["\\Seen".to_string()], sink, p)
                .await
        }
        OpKind::Star => {
            session
                .uid_store(uids, "+FLAGS.SILENT", &["\\Flagged".to_string()], sink, p)
                .await
        }
        OpKind::Unstar => {
            session
                .uid_store(uids, "-FLAGS.SILENT", &["\\Flagged".to_string()], sink, p)
                .await
        }
        OpKind::Trash => {
            if let Some(trash) = special.trash.as_deref() {
                if current_folder.eq_ignore_ascii_case(trash) {
                    Ok(())
                } else {
                    session
                        .uid_move_or_copy_expunge(uids, trash, sink, p)
                        .await
                }
            } else {
                session
                    .uid_store(uids, "+X-GM-LABELS", &["\\Trash".to_string()], sink, p)
                    .await?;
                if in_inbox {
                    session.uid_delete_and_expunge(uids, sink, p).await
                } else {
                    session
                        .uid_store(uids, "-X-GM-LABELS", &["\\Inbox".to_string()], sink, p)
                        .await
                }
            }
        }
        OpKind::Untrash => {
            if in_inbox {
                Ok(())
            } else if special
                .trash
                .as_deref()
                .is_some_and(|t| current_folder.eq_ignore_ascii_case(t))
            {
                session
                    .uid_move_or_copy_expunge(uids, &special.inbox, sink, p)
                    .await
            } else {
                session.uid_copy(uids, &special.inbox, sink, p).await
            }
        }
        OpKind::MarkSpam => {
            if let Some(junk) = special.junk.as_deref() {
                if current_folder.eq_ignore_ascii_case(junk) {
                    Ok(())
                } else {
                    session.uid_move_or_copy_expunge(uids, junk, sink, p).await
                }
            } else {
                session
                    .uid_store(uids, "+X-GM-LABELS", &["\\Spam".to_string()], sink, p)
                    .await?;
                if in_inbox {
                    session.uid_delete_and_expunge(uids, sink, p).await
                } else {
                    session
                        .uid_store(uids, "-X-GM-LABELS", &["\\Inbox".to_string()], sink, p)
                        .await
                }
            }
        }
        OpKind::UnmarkSpam => {
            if in_inbox {
                Ok(())
            } else if special
                .junk
                .as_deref()
                .is_some_and(|j| current_folder.eq_ignore_ascii_case(j))
            {
                session
                    .uid_move_or_copy_expunge(uids, &special.inbox, sink, p)
                    .await
            } else {
                session.uid_copy(uids, &special.inbox, sink, p).await
            }
        }
        OpKind::ApplyLabel => {
            if let Some(lbl) = extract_label_id(op) {
                let xgm = hearth_label_to_gmail_xgm(&lbl);
                session
                    .uid_store(uids, "+X-GM-LABELS", &[xgm], sink, p)
                    .await?;
            }
            Ok(())
        }
        OpKind::RemoveLabel => {
            if let Some(lbl) = extract_label_id(op) {
                let xgm = hearth_label_to_gmail_xgm(&lbl);
                session
                    .uid_store(uids, "-X-GM-LABELS", &[xgm], sink, p)
                    .await?;
            }
            Ok(())
        }
        OpKind::MoveCategory => {
            if is_move_to_spam_category(op) {
                if let Some(junk) = special.junk.as_deref() {
                    if !current_folder.eq_ignore_ascii_case(junk) {
                        session
                            .uid_move_or_copy_expunge(uids, junk, sink, p)
                            .await?;
                    }
                } else {
                    session
                        .uid_store(uids, "+X-GM-LABELS", &["\\Spam".to_string()], sink, p)
                        .await?;
                    if in_inbox {
                        session.uid_delete_and_expunge(uids, sink, p).await?;
                    } else {
                        session
                            .uid_store(uids, "-X-GM-LABELS", &["\\Inbox".to_string()], sink, p)
                            .await?;
                    }
                }
            }
            Ok(())
        }
        OpKind::SetNeedsReply => Ok(()),
    }
}

async fn apply_generic_imap_op(
    session: &mut ImapSession,
    current_folder: &str,
    uids: &[u32],
    special: &SpecialFolders,
    op: &Operation,
    sink: &dyn NetworkLogSink,
) -> Result<()> {
    let p = NetworkLogPurpose::MailMutation;
    match &op.kind {
        OpKind::MarkRead => session
            .uid_store(uids, "+FLAGS.SILENT", &["\\Seen".to_string()], sink, p)
            .await
            .map_err(ImapProtoError::into_hearth_error),
        OpKind::MarkUnread => session
            .uid_store(uids, "-FLAGS.SILENT", &["\\Seen".to_string()], sink, p)
            .await
            .map_err(ImapProtoError::into_hearth_error),
        OpKind::Star => session
            .uid_store(uids, "+FLAGS.SILENT", &["\\Flagged".to_string()], sink, p)
            .await
            .map_err(ImapProtoError::into_hearth_error),
        OpKind::Unstar => session
            .uid_store(uids, "-FLAGS.SILENT", &["\\Flagged".to_string()], sink, p)
            .await
            .map_err(ImapProtoError::into_hearth_error),
        OpKind::Archive | OpKind::Snooze => {
            let Some(dest) = special.archive.as_deref().or(special.all_mail.as_deref()) else {
                return Err(HearthError::Unsupported(
                    "IMAP server has no Archive or All Mail folder to archive mail into"
                        .to_string(),
                ));
            };
            if !current_folder.eq_ignore_ascii_case(dest) {
                session
                    .uid_move_or_copy_expunge(uids, dest, sink, p)
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;
            }
            Ok(())
        }
        OpKind::Unarchive | OpKind::Unsnooze | OpKind::Untrash | OpKind::UnmarkSpam => {
            if !current_folder.eq_ignore_ascii_case(&special.inbox) {
                session
                    .uid_move_or_copy_expunge(uids, &special.inbox, sink, p)
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;
            }
            Ok(())
        }
        OpKind::Trash => {
            if let Some(trash) = special.trash.as_deref() {
                if !current_folder.eq_ignore_ascii_case(trash) {
                    session
                        .uid_move_or_copy_expunge(uids, trash, sink, p)
                        .await
                        .map_err(ImapProtoError::into_hearth_error)?;
                }
            } else {
                session
                    .uid_store(uids, "+FLAGS.SILENT", &["\\Deleted".to_string()], sink, p)
                    .await
                    .map_err(ImapProtoError::into_hearth_error)?;
            }
            Ok(())
        }
        OpKind::MarkSpam => {
            if let Some(junk) = special.junk.as_deref() {
                if !current_folder.eq_ignore_ascii_case(junk) {
                    session
                        .uid_move_or_copy_expunge(uids, junk, sink, p)
                        .await
                        .map_err(ImapProtoError::into_hearth_error)?;
                }
            }
            Ok(())
        }
        OpKind::MoveCategory => {
            if is_move_to_spam_category(op) {
                if let Some(junk) = special.junk.as_deref() {
                    if !current_folder.eq_ignore_ascii_case(junk) {
                        session
                            .uid_move_or_copy_expunge(uids, junk, sink, p)
                            .await
                            .map_err(ImapProtoError::into_hearth_error)?;
                    }
                }
            }
            Ok(())
        }
        OpKind::ApplyLabel | OpKind::RemoveLabel | OpKind::SetNeedsReply => Ok(()),
    }
}

fn sanitize_imap_error(err: ImapProtoError, raw_secret: &str) -> HearthError {
    let clean = sanitize_secret_text(&err.to_string(), raw_secret);
    match err {
        ImapProtoError::AuthFailed(_) => HearthError::AuthRequired {
            provider: "imap".to_string(),
            message: clean,
        },
        ImapProtoError::Timeout(_) => HearthError::Timeout {
            provider: "imap".to_string(),
            message: clean,
        },
        ImapProtoError::Connect(_) | ImapProtoError::Disconnected(_) => HearthError::Network {
            provider: "imap".to_string(),
            message: clean,
        },
        ImapProtoError::NotFound(_) => HearthError::NotFound(clean),
        ImapProtoError::Protocol(_) => HearthError::Provider {
            provider: "imap".to_string(),
            message: clean,
        },
    }
}

async fn wait_backoff_or_cancel(delay: Duration, cancel: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        changed = cancel.changed() => changed.is_err() || *cancel.borrow(),
        () = tokio::time::sleep(delay) => *cancel.borrow(),
    }
}

fn parse_locator_from_headers_json(
    raw: Option<&str>,
    provider_thread_id: &str,
) -> Option<MessageLocator> {
    let val: Value = serde_json::from_str(raw?).ok()?;
    let obj = val.as_object()?;
    let folder = obj.get(HEADER_IMAP_FOLDER)?.as_str()?.to_string();
    let uid = obj.get(HEADER_IMAP_UID)?.as_str()?.parse::<u32>().ok()?;
    let message_id_header = obj
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("message-id"))
        .and_then(|(_, v)| v.as_str())
        .map(ToString::to_string);
    Some(MessageLocator {
        folder,
        uid,
        message_id_header,
        provider_thread_id: provider_thread_id.to_string(),
    })
}

fn strip_account_prefix<'a>(account_id: &str, id: &'a str) -> &'a str {
    let prefix = format!("{account_id}:");
    id.strip_prefix(&prefix).unwrap_or(id)
}

fn resolve_provider_thread_id(account: &Account, op: &Operation) -> String {
    if let Some(tid) = op
        .payload_json
        .as_ref()
        .and_then(|v| v.get("provider_thread_id"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        return tid.to_string();
    }
    strip_account_prefix(&account.id, &op.thread_id).to_string()
}

fn extract_label_id(op: &Operation) -> Option<String> {
    let payload = op.payload_json.as_ref()?;
    if let Some(s) = payload.as_str().filter(|s| !s.trim().is_empty()) {
        return Some(s.to_string());
    }
    for key in ["provider_label_id", "label_id", "label"] {
        if let Some(s) = payload
            .get(key)
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn is_move_to_spam_category(op: &Operation) -> bool {
    let Some(payload) = op.payload_json.as_ref() else {
        return false;
    };
    let candidate = payload.as_str().or_else(|| {
        payload
            .get("category_id")
            .or_else(|| payload.get("category"))
            .or_else(|| payload.get("slug"))
            .and_then(|v| v.as_str())
    });
    candidate.is_some_and(hearth_core::is_spam_category_ref)
}

fn folder_hash_short(folder: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in folder.as_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:08x}")
}

/// Formats a UTC timestamp as an RFC 3501 IMAP search date (`DD-Mon-YYYY` in English).
fn format_imap_search_date(dt: DateTime<Utc>) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month = MONTHS[(dt.month0() as usize).min(11)];
    format!("{:02}-{month}-{:04}", dt.day(), dt.year())
}
