//! Phase 1A Gmail provider: OAuth loopback + PKCE (S256), `history.list` sync,
//! MIME thread fetching, queued mutation ops, and explicit user-only send.

pub mod attachments;
pub mod batch;
pub mod client_config;
pub mod crypto;
pub mod drafts;
pub mod mime;
pub mod network;
pub mod oauth;
pub mod people;
pub mod quota;

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use futures_util::stream::{self, StreamExt};
use hearth_core::{
    Account, Database, FetchedThread, HearthError, KeychainSecretStore, MailProvider,
    MailProviderKind, NetworkLogEntry, NetworkLogPurpose, OpKind, Operation, Result, SecretStore,
    SendResult, SyncResult, UserInitiatedSend,
};
use reqwest::Method;
use serde::Deserialize;
use serde_json::json;
use url::Url;
use uuid::Uuid;

use crate::batch::{
    build_multipart_batch_request, parse_multipart_batch_response, BatchSubRequest,
    DEFAULT_BATCH_MAX_REQUESTS, GMAIL_BATCH_HARD_LIMIT, METADATA_SYNC_HEADERS,
};
use crate::mime::{build_raw_send_rfc822, gmail_thread_to_fetched, GmailThreadResource};
use crate::network::{
    execute_logged_request, DatabaseNetworkLogSink, HttpResponse, LoggedRequest, NetworkLogSink,
    NoopNetworkLogSink,
};
use crate::oauth::{
    load_tokens, DEFAULT_GOOGLE_OAUTH_AUTH_URL, DEFAULT_GOOGLE_OAUTH_REVOKE_URL,
    DEFAULT_GOOGLE_OAUTH_TOKEN_URL,
};
use crate::quota::{cost as quota_cost, SystemQuotaClock};

pub use crate::batch::{
    DEFAULT_BATCH_MAX_REQUESTS as GMAIL_DEFAULT_BATCH_MAX_REQUESTS,
    METADATA_SYNC_HEADERS as GMAIL_METADATA_SYNC_HEADERS,
};
pub use crate::client_config::{
    delete_legacy_oauth_client, embedded_hearth_oauth_client, is_google_calendar_oauth_enabled,
    mask_client_id, oauth_client_status, parse_embedded_oauth_client,
    parse_google_calendar_oauth_enabled, GmailOAuthClient, GmailOAuthClientStatus,
    LegacyOAuthClientKind, GOOGLE_CALENDAR_OAUTH_ENABLED_IN_RELEASE,
    HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH_ENV, HEARTH_GOOGLE_CLIENT_ID_ENV,
    HEARTH_GOOGLE_CLIENT_SECRET_ENV, LEGACY_BYO_RECONNECT_MESSAGE,
    LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY,
};
pub use crate::crypto::{
    base64_decode_lenient, base64url_encode_no_pad, compute_pkce_challenge_s256,
    generate_oauth_state, generate_pkce_s256, sha256, PkceChallenge,
};
pub use crate::drafts::{
    GmailDraftDetail, GmailDraftListItem, GmailDraftPartDescriptor, GmailDraftWriteInput,
    GmailDraftWriteResult,
};
pub use crate::network::{InMemoryNetworkLogSink, NetworkLogSink as GmailNetworkLogSink};
pub use crate::oauth::{
    build_authorize_url, build_authorize_url_with_hint, build_authorize_url_with_options,
    calendar_token_secret_key, people_token_secret_key, token_has_any_people_scope,
    token_has_calendar_scopes, token_has_gmail_modify_scope, token_has_scope,
    token_people_scope_status, token_secret_key, validate_requested_scopes,
    GooglePeopleScopeStatus, OAuthCallback, OAuthFlowSession, OAuthTokens,
    APPROVED_GOOGLE_OAUTH_SCOPES, DEFAULT_GOOGLE_OAUTH_REVOKE_URL as GOOGLE_OAUTH_REVOKE_URL,
    GMAIL_MODIFY_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE, GOOGLE_CALENDAR_LIST_READONLY_SCOPE,
    GOOGLE_CALENDAR_SCOPES, GOOGLE_PEOPLE_CONTACTS_SCOPE, GOOGLE_PEOPLE_SCOPES,
    HEARTH_GMAIL_SCOPES,
};
pub use crate::people::{DEFAULT_GOOGLE_PEOPLE_API_BASE_URL, DIFFERENT_ACCOUNT_ERROR_MESSAGE};
pub use crate::quota::{
    GmailQuotaManager, QuotaClock, QuotaConfig, QuotaPriority, VirtualQuotaClock,
};

pub const DEFAULT_GMAIL_API_BASE_URL: &str = "https://gmail.googleapis.com";
pub const DEFAULT_GOOGLE_CALENDAR_API_BASE_URL: &str = "https://www.googleapis.com";
/// Maximum raw RFC 2822 byte size sent via JSON `messages/send`; larger messages use
/// `POST /upload/gmail/v1/users/me/messages/send?uploadType=multipart`.
pub const GMAIL_MULTIPART_UPLOAD_THRESHOLD_BYTES: usize = 4 * 1024 * 1024;
/// Outgoing send payload size above which HTTP timeout is extended to at least 120 seconds.
pub const GMAIL_LARGE_SEND_TIMEOUT_THRESHOLD_BYTES: usize = 1024 * 1024;
/// Minimum HTTP timeout applied to large (> 1 MB) Gmail outgoing sends.
pub const GMAIL_LARGE_SEND_TIMEOUT: Duration = Duration::from_secs(120);
/// Maximum number of Sent threads fetched during the one-time 30-day Sent backfill.
pub const SENT_BACKFILL_MAX_THREADS: usize = 500;
/// Lookback window in days for the one-time Sent backfill (`q=newer_than:30d`).
pub const SENT_BACKFILL_DAYS: u32 = 30;
/// Maximum sub-requests bundled per `/batch/gmail/v1` call when requesting `format=full`.
const FULL_FORMAT_BATCH_MAX_REQUESTS: usize = 3;
/// Incremental syncs touching at most this many threads fetch `format=full` directly so
/// newly arrived mail opens immediately; larger catch-ups use `format=metadata`.
const INCREMENTAL_FULL_FORMAT_THRESHOLD: usize = 3;
/// Cap on inline retries inside a single batch chunk before yielding to the scheduler
/// (checkpointed incremental sync resumes from the next chunk after cooldown).
const MAX_BATCH_INLINE_RETRIES: usize = 3;

/// Fetch detail level for Gmail thread retrieval.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GmailFetchFormat {
    /// Quota- and bandwidth-lean metadata (`format=metadata` with header allowlist) for list views.
    /// Opening a thread loads its full MIME payload on demand via `MailProvider::fetch_thread`.
    #[default]
    Metadata,
    /// Complete MIME body payload (`format=full`).
    Full,
}

/// Configuration for `GmailProvider` endpoints and OAuth client settings.
#[derive(Clone)]
pub struct GmailConfig {
    pub api_base_url: String,
    pub people_api_base_url: String,
    pub calendar_api_base_url: String,
    pub oauth_auth_url: String,
    pub oauth_token_url: String,
    pub oauth_revoke_url: String,
    /// Embedded official Hearth OAuth client (defaults to compile-time `HEARTH_GOOGLE_CLIENT_ID`).
    pub hearth_oauth_client: Option<GmailOAuthClient>,
    /// Whether new Google Calendar OAuth connections are enabled (defaults to centralized release gate).
    pub google_calendar_oauth_enabled: bool,
    pub initial_sync_max_threads: usize,
    pub request_timeout: Duration,
    /// Maximum automatic retries on Gmail HTTP 429 or HTTP 403 quota/rate-limit errors during sync.
    pub rate_limit_max_retries: usize,
    /// Maximum short inline retries on 429/403 quota errors for interactive mutations (`apply_op`)
    /// before returning `HearthError::RateLimited` to the durable `OpEngine` queue.
    pub rate_limit_mutation_max_retries: usize,
    /// Base backoff delay for rate-limit retries (doubles with jitter up to 64s).
    pub rate_limit_base_backoff: Duration,
    /// Legacy spacing hint retained for config compatibility; pacing is enforced by `quota`.
    pub initial_sync_request_delay: Duration,
    /// Maximum thread fetches kept in flight at once during initial sync (bounded by `quota`).
    pub initial_sync_concurrency: usize,
    /// Threads handed to the caller per batch during initial sync, so the inbox fills
    /// progressively instead of waiting for the whole first sync.
    pub initial_sync_batch_size: usize,
    /// Detail level used when fetching threads during initial sync (`Metadata` by default).
    pub initial_sync_fetch_format: GmailFetchFormat,
    /// Maximum sub-requests bundled per `POST /batch/gmail/v1` call (`<= 1` disables batching).
    pub batch_max_requests: usize,
    /// Per-account quota budget (units/min, burst, interactive reserve, concurrency cap).
    pub quota: QuotaConfig,
    /// Maximum recent Gmail `SPAM`-labeled threads fetched per sync to populate the
    /// dedicated Spam carve-out folder (capped & best-effort so inbox sync never slows).
    pub spam_sync_max_threads: usize,
}

impl fmt::Debug for GmailConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GmailConfig")
            .field("api_base_url", &self.api_base_url)
            .field("people_api_base_url", &self.people_api_base_url)
            .field("calendar_api_base_url", &self.calendar_api_base_url)
            .field("oauth_auth_url", &self.oauth_auth_url)
            .field("oauth_token_url", &self.oauth_token_url)
            .field("oauth_revoke_url", &self.oauth_revoke_url)
            .field("hearth_oauth_client", &self.hearth_oauth_client)
            .field(
                "google_calendar_oauth_enabled",
                &self.google_calendar_oauth_enabled,
            )
            .field("initial_sync_max_threads", &self.initial_sync_max_threads)
            .field("request_timeout", &self.request_timeout)
            .field("rate_limit_max_retries", &self.rate_limit_max_retries)
            .field(
                "rate_limit_mutation_max_retries",
                &self.rate_limit_mutation_max_retries,
            )
            .field("rate_limit_base_backoff", &self.rate_limit_base_backoff)
            .field(
                "initial_sync_request_delay",
                &self.initial_sync_request_delay,
            )
            .field("initial_sync_concurrency", &self.initial_sync_concurrency)
            .field("initial_sync_batch_size", &self.initial_sync_batch_size)
            .field("initial_sync_fetch_format", &self.initial_sync_fetch_format)
            .field("batch_max_requests", &self.batch_max_requests)
            .field("quota", &self.quota)
            .field("spam_sync_max_threads", &self.spam_sync_max_threads)
            .finish()
    }
}

impl Default for GmailConfig {
    fn default() -> Self {
        Self {
            api_base_url: DEFAULT_GMAIL_API_BASE_URL.to_string(),
            people_api_base_url: DEFAULT_GOOGLE_PEOPLE_API_BASE_URL.to_string(),
            calendar_api_base_url: DEFAULT_GOOGLE_CALENDAR_API_BASE_URL.to_string(),
            oauth_auth_url: DEFAULT_GOOGLE_OAUTH_AUTH_URL.to_string(),
            oauth_token_url: DEFAULT_GOOGLE_OAUTH_TOKEN_URL.to_string(),
            oauth_revoke_url: DEFAULT_GOOGLE_OAUTH_REVOKE_URL.to_string(),
            hearth_oauth_client: embedded_hearth_oauth_client(),
            google_calendar_oauth_enabled: is_google_calendar_oauth_enabled(),
            initial_sync_max_threads: 100,
            request_timeout: Duration::from_secs(30),
            rate_limit_max_retries: 6,
            rate_limit_mutation_max_retries: 3,
            rate_limit_base_backoff: Duration::from_secs(1),
            initial_sync_request_delay: Duration::ZERO,
            initial_sync_concurrency: 2,
            initial_sync_batch_size: 10,
            initial_sync_fetch_format: GmailFetchFormat::Metadata,
            batch_max_requests: DEFAULT_BATCH_MAX_REQUESTS,
            quota: QuotaConfig::default(),
            spam_sync_max_threads: 25,
        }
    }
}

/// Detailed sync output including fetched threads and deleted thread IDs for SQLite persistence.
#[derive(Debug, Clone)]
pub struct GmailSyncDetails {
    pub result: SyncResult,
    pub fetched_threads: Vec<FetchedThread>,
    pub deleted_thread_ids: Vec<String>,
}

/// Summary returned after a one-time Gmail Sent backfill completes cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GmailSentBackfillResult {
    pub account_id: String,
    pub threads_fetched: usize,
    pub messages_fetched: usize,
    pub completed_at: DateTime<Utc>,
}

/// Maximum TCP connect timeout for Gmail API & OAuth HTTP calls so dead/blackholed interfaces
/// fail fast instead of hanging for the full request timeout.
const GMAIL_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// TCP keep-alive probe interval for Gmail HTTP sockets so half-open NAT/sleep connections are
/// detected quickly.
const GMAIL_TCP_KEEPALIVE: Duration = Duration::from_secs(30);
/// Idle connection pool timeout so pooled sockets do not linger across sleep/network switches.
const GMAIL_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

type TokenRefreshedHook = Arc<dyn Fn(&str) + Send + Sync>;

fn build_gmail_http_client(timeout: Duration, label: &str) -> std::result::Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(GMAIL_CONNECT_TIMEOUT)
        .tcp_keepalive(Some(GMAIL_TCP_KEEPALIVE))
        .pool_idle_timeout(Some(GMAIL_POOL_IDLE_TIMEOUT))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("Failed to configure {label}: {}", error.without_url()))
}

/// Direct Gmail API provider implementing `hearth_core::MailProvider`.
#[derive(Clone)]
pub struct GmailProvider {
    config: GmailConfig,
    http: Arc<RwLock<std::result::Result<reqwest::Client, String>>>,
    send_http: Arc<RwLock<std::result::Result<reqwest::Client, String>>>,
    secrets: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    quota: GmailQuotaManager,
    on_token_refreshed: Arc<RwLock<Option<TokenRefreshedHook>>>,
}

impl Default for GmailProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl GmailProvider {
    /// Creates a `GmailProvider` using default Google endpoints and macOS Keychain secret storage.
    pub fn new() -> Self {
        Self::with_dependencies(
            GmailConfig::default(),
            Arc::new(KeychainSecretStore::default()),
            Arc::new(NoopNetworkLogSink),
        )
    }

    /// Creates a `GmailProvider` backed by explicit `SecretStore` and `NetworkLogSink` implementations.
    pub fn with_dependencies(
        config: GmailConfig,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
    ) -> Self {
        Self::with_dependencies_and_clock(
            config,
            secrets,
            network_log,
            Arc::new(SystemQuotaClock::new()),
        )
    }

    /// Creates a `GmailProvider` with an injectable [`QuotaClock`] for deterministic tests.
    pub fn with_dependencies_and_clock(
        config: GmailConfig,
        secrets: Arc<dyn SecretStore>,
        network_log: Arc<dyn NetworkLogSink>,
        clock: Arc<dyn QuotaClock>,
    ) -> Self {
        let http = build_gmail_http_client(config.request_timeout, "Gmail HTTP client");
        let send_timeout = config.request_timeout.max(GMAIL_LARGE_SEND_TIMEOUT);
        let send_http = build_gmail_http_client(send_timeout, "Gmail large-send HTTP client");
        let quota = GmailQuotaManager::with_clock(config.quota, clock);
        Self {
            config,
            http: Arc::new(RwLock::new(http)),
            send_http: Arc::new(RwLock::new(send_http)),
            secrets,
            network_log,
            quota,
            on_token_refreshed: Arc::new(RwLock::new(None)),
        }
    }

    /// Convenience constructor wired directly to Hearth Mail's SQLite `Database` for `network_log`.
    pub fn from_database(
        config: GmailConfig,
        secrets: Arc<dyn SecretStore>,
        db: Database,
    ) -> Self {
        Self::with_dependencies(config, secrets, Arc::new(DatabaseNetworkLogSink::new(db)))
    }

    /// Rebuilds the internal `reqwest::Client` instances to drop all pooled keep-alive sockets
    /// immediately (called after OS wake-from-sleep, network reachability changes, or manual retry
    /// following a network/timeout error).
    pub fn reset_http_clients(&self) {
        let fresh_http =
            build_gmail_http_client(self.config.request_timeout, "Gmail HTTP client");
        let send_timeout = self.config.request_timeout.max(GMAIL_LARGE_SEND_TIMEOUT);
        let fresh_send =
            build_gmail_http_client(send_timeout, "Gmail large-send HTTP client");
        if let Ok(mut guard) = self.http.write() {
            *guard = fresh_http;
        }
        if let Ok(mut guard) = self.send_http.write() {
            *guard = fresh_send;
        }
    }

    /// Registers a callback invoked with `account_id` whenever an OAuth access token refresh
    /// succeeds, so `SyncScheduler` can immediately retry backed-off sync & pending local ops.
    pub fn set_on_token_refreshed(&self, cb: TokenRefreshedHook) {
        if let Ok(mut guard) = self.on_token_refreshed.write() {
            *guard = Some(cb);
        }
    }

    fn notify_token_refreshed(&self, account_id: &str) {
        let hook = self
            .on_token_refreshed
            .read()
            .ok()
            .and_then(|g| g.clone());
        if let Some(cb) = hook {
            cb(account_id);
        }
    }

    fn http_client(&self) -> Result<reqwest::Client> {
        let guard = self
            .http
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clone().map_err(|message| HearthError::Provider {
            provider: self.id().to_string(),
            message,
        })
    }

    fn http_client_for_request(
        &self,
        purpose: NetworkLogPurpose,
        body_len: usize,
    ) -> Result<reqwest::Client> {
        if matches!(
            purpose,
            NetworkLogPurpose::MailSend | NetworkLogPurpose::MailMutation
        ) && body_len > GMAIL_LARGE_SEND_TIMEOUT_THRESHOLD_BYTES
        {
            let guard = self
                .send_http
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone().map_err(|message| HearthError::Provider {
                provider: self.id().to_string(),
                message,
            })
        } else {
            self.http_client()
        }
    }

    pub fn config(&self) -> &GmailConfig {
        &self.config
    }

    /// Exposes the shared per-account quota manager (for inspection/telemetry/tests).
    pub fn quota_manager(&self) -> &GmailQuotaManager {
        &self.quota
    }

    /// Returns the UTC timestamp until which `account_id` is in a shared Gmail rate-limit cooldown,
    /// if currently rate-limited. Used by the background sync scheduler to avoid tight loops.
    pub fn rate_limited_until(&self, account_id: &str) -> Option<DateTime<Utc>> {
        self.quota.rate_limited_until(account_id)
    }

    /// Starts a loopback `127.0.0.1:0` listener and returns the PKCE S256 authorization session
    /// for Hearth Mail's official Google OAuth client (`HEARTH_GMAIL_SCOPES`).
    pub async fn start_oauth_flow(&self) -> Result<OAuthFlowSession> {
        self.start_oauth_flow_with_hint(None).await
    }

    /// Same as [`Self::start_oauth_flow`], optionally passing a `login_hint` email so
    /// in-place Reconnect pre-selects the account that needs fresh authorization.
    /// Note: `login_hint` is never trusted as proof of identity; the caller must verify the
    /// returned account email against the expected mailbox.
    pub async fn start_oauth_flow_with_hint(
        &self,
        login_hint: Option<&str>,
    ) -> Result<OAuthFlowSession> {
        let client = self.require_official_oauth_client()?;
        let scopes: Vec<String> = HEARTH_GMAIL_SCOPES
            .iter()
            .filter(|s| {
                self.config.google_calendar_oauth_enabled
                    || !GOOGLE_CALENDAR_SCOPES.contains(s)
            })
            .map(|s| (*s).to_string())
            .collect();
        oauth::start_oauth_flow_with_hint(
            &self.config.oauth_auth_url,
            &client.client_id,
            &scopes,
            login_hint,
        )
        .await
    }

    /// The configured embedded official Hearth OAuth client, if available.
    pub fn hearth_oauth_client(&self) -> Option<&GmailOAuthClient> {
        self.config
            .hearth_oauth_client
            .as_ref()
            .filter(|c| !c.client_id.trim().is_empty())
    }

    /// Returns `true` when new Google Calendar OAuth connections are enabled in this build.
    pub fn is_google_calendar_oauth_enabled(&self) -> bool {
        self.config.google_calendar_oauth_enabled
    }

    /// Non-secret availability summary of the official Hearth Google OAuth client for the UI.
    pub fn oauth_client_status(&self) -> GmailOAuthClientStatus {
        oauth_client_status(
            self.hearth_oauth_client(),
            self.config.google_calendar_oauth_enabled,
        )
    }

    fn require_official_oauth_client(&self) -> Result<GmailOAuthClient> {
        self.hearth_oauth_client().cloned().ok_or_else(|| {
            HearthError::Config(
                "Sign in with Google is not available in this build. Use an official Hearth Mail release, or connect your account with an app password."
                    .to_string(),
            )
        })
    }

    /// Fetches the connected mailbox address (`users/me/profile` → `emailAddress`).
    pub async fn fetch_account_email(&self, account: &Account) -> Result<Option<String>> {
        let url = self.endpoint_url("/gmail/v1/users/me/profile")?;
        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::OAuth,
                Method::GET,
                url.as_str(),
                None,
                None,
                quota_cost::PROFILE_GET,
                QuotaPriority::Interactive,
            )
            .await?;
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }
        let profile: GmailProfileResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail profile response: {e}"))
        })?;
        Ok(profile.email_address.filter(|e| !e.trim().is_empty()))
    }

    /// Exchanges an authorization code + PKCE `code_verifier` for tokens stored in `SecretStore`
    /// using the official Hearth Google OAuth client.
    ///
    /// Fails without storing anything if Google's token response explicitly includes `scope` and
    /// omits `gmail.modify`.
    pub async fn exchange_code(
        &self,
        account_id: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OAuthTokens> {
        let client = self.require_official_oauth_client()?;
        let http = self.http_client()?;
        let tokens = oauth::exchange_code_without_saving(
            &http,
            self.network_log.as_ref(),
            self.id(),
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            code,
            code_verifier,
            redirect_uri,
        )
        .await?;
        if tokens.scope.is_some() && !token_has_gmail_modify_scope(&tokens) {
            return Err(HearthError::Provider {
                provider: self.id().to_string(),
                message: "Gmail permission was not granted. Approve Gmail access to connect your mailbox."
                    .to_string(),
            });
        }
        oauth::save_tokens(self.secrets.as_ref(), account_id, &tokens)?;
        Ok(tokens)
    }

    /// Refreshes the stored access token for `account_id` using the official Hearth Google OAuth
    /// client. Refuses legacy BYO tokens without making any network request.
    pub async fn refresh_access_token(&self, account_id: &str) -> Result<OAuthTokens> {
        let existing = load_tokens(self.secrets.as_ref(), account_id)?;
        if existing.is_legacy_byo() {
            return Err(HearthError::AuthDeadToken {
                provider: self.id().to_string(),
                reason: LEGACY_BYO_RECONNECT_MESSAGE.to_string(),
            });
        }
        let client = self.require_official_oauth_client()?;
        let http = self.http_client()?;
        let refreshed = oauth::refresh_access_token(
            &http,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            self.id(),
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            account_id,
        )
        .await?;
        self.notify_token_refreshed(account_id);
        Ok(refreshed)
    }

    /// Revokes the stored Google OAuth token for `account_id` at Google's revocation endpoint.
    ///
    /// Returns `Ok(true)` if a stored token was revoked, `Ok(false)` if no OAuth token was stored
    /// for `account_id`, or `Err` if the revocation request failed.
    pub async fn revoke_tokens(&self, account_id: &str) -> Result<bool> {
        let http = self.http_client()?;
        oauth::revoke_token(
            &http,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            self.id(),
            &self.config.oauth_revoke_url,
            account_id,
        )
        .await
    }

    /// Deletes any legacy BYO isolated Google People or Calendar tokens for `account_id`.
    /// Official tokens are left untouched.
    pub fn delete_legacy_byo_isolated_tokens(&self, account_id: &str) {
        let people_key = people_token_secret_key(account_id);
        if oauth::load_tokens_at_key(self.secrets.as_ref(), &people_key)
            .is_ok_and(|t| t.is_legacy_byo())
        {
            let _ = self.secrets.delete_secret(&people_key);
        }
        let cal_key = calendar_token_secret_key(account_id);
        if oauth::load_tokens_at_key(self.secrets.as_ref(), &cal_key)
            .is_ok_and(|t| t.is_legacy_byo())
        {
            let _ = self.secrets.delete_secret(&cal_key);
        }
    }

    /// Starts a standalone loopback PKCE S256 OAuth flow for saved Google Contacts
    /// (`contacts.readonly`) using the official Hearth client.
    /// Never uses `include_granted_scopes` and never alters existing Gmail mail tokens.
    pub async fn start_people_oauth(&self, login_hint: Option<&str>) -> Result<OAuthFlowSession> {
        let client = self.require_official_oauth_client()?;
        let scopes: Vec<String> = GOOGLE_PEOPLE_SCOPES
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        oauth::start_oauth_flow_with_options(
            &self.config.oauth_auth_url,
            &client.client_id,
            &scopes,
            login_hint,
            "consent",
        )
        .await
    }

    /// Exchanges an authorization code for Google contacts tokens using the official Hearth client,
    /// verifies that at least one contacts scope was granted and that the granted token matches
    /// `expected_email` (case-insensitive), handles missing `refresh_token` without wiping valid
    /// official state, and stores the isolated tokens under `people_token_secret_key(account_id)`
    /// without touching Gmail mail or Calendar tokens.
    pub async fn exchange_people_code(
        &self,
        account_id: &str,
        expected_email: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OAuthTokens> {
        let client = self.require_official_oauth_client()?;
        let http = self.http_client()?;
        let mut tokens = oauth::exchange_code_without_saving(
            &http,
            self.network_log.as_ref(),
            "google_people",
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            code,
            code_verifier,
            redirect_uri,
        )
        .await?;

        if !token_has_any_people_scope(&tokens) {
            return Err(HearthError::Provider {
                provider: "google_people".to_string(),
                message: "Google contacts permission was not granted".to_string(),
            });
        }

        people::verify_token_email(
            &http,
            self.network_log.as_ref(),
            &self.config.api_base_url,
            &self.config.people_api_base_url,
            &self.config.calendar_api_base_url,
            &tokens,
            expected_email,
        )
        .await?;

        let key = people_token_secret_key(account_id);
        let has_new_refresh = tokens
            .refresh_token
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());

        if !has_new_refresh {
            let existing_isolated = oauth::load_tokens_at_key(self.secrets.as_ref(), &key).ok();
            let reusable_refresh = existing_isolated
                .as_ref()
                .filter(|existing| existing.is_official())
                .and_then(|existing| existing.refresh_token.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);

            if let Some(refresh_token) = reusable_refresh {
                tokens.refresh_token = Some(refresh_token);
            } else {
                return Err(HearthError::Provider {
                    provider: "google_people".to_string(),
                    message: "Google did not return a refresh token for contacts access. Try granting access again, or remove Hearth Mail in your Google Account permissions and reconnect."
                        .to_string(),
                });
            }
        }

        oauth::save_tokens_at_key(self.secrets.as_ref(), &key, &tokens)?;
        Ok(tokens)
    }

    /// Returns which Google contacts scopes are currently granted for `account_id` on official
    /// Hearth OAuth tokens. Legacy BYO tokens and missing/empty `scope` report not granted.
    pub fn people_scope_status(&self, account_id: &str) -> GooglePeopleScopeStatus {
        people::people_scope_status_for_account(self.secrets.as_ref(), account_id)
    }

    /// Returns `true` when `account_id` currently has at least one granted Google contacts scope
    /// on an official Hearth OAuth token.
    pub fn has_people_authorization(&self, account_id: &str) -> bool {
        self.people_scope_status(account_id).any_granted()
    }

    /// Deletes only the isolated Google People token bundle for `account_id`, leaving Gmail mail
    /// and Calendar tokens completely untouched.
    pub fn delete_people_tokens(&self, account_id: &str) -> Result<()> {
        self.secrets
            .delete_secret(&people_token_secret_key(account_id))
    }

    /// Starts a standalone loopback PKCE S256 OAuth flow for Google Calendar
    /// (`calendar.calendarlist.readonly` + `calendar.events`) using the official Hearth client.
    /// Enforces [`GmailConfig::google_calendar_oauth_enabled`], never uses
    /// `include_granted_scopes`, and never alters existing Gmail mail tokens.
    pub async fn start_calendar_oauth(&self, login_hint: Option<&str>) -> Result<OAuthFlowSession> {
        if !self.config.google_calendar_oauth_enabled {
            return Err(HearthError::Config(
                "New Google Calendar connections are temporarily unavailable while Google finishes reviewing Hearth Mail's Calendar permissions. You can still use existing calendars or connect via CalDAV."
                    .to_string(),
            ));
        }
        let client = self.require_official_oauth_client()?;
        let scopes: Vec<String> = GOOGLE_CALENDAR_SCOPES
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        oauth::start_oauth_flow_with_options(
            &self.config.oauth_auth_url,
            &client.client_id,
            &scopes,
            login_hint,
            "consent",
        )
        .await
    }

    /// Exchanges an authorization code for Google Calendar tokens, verifies both required scopes
    /// and account email match, preserves any existing official refresh token if Google omits a
    /// fresh one, and stores isolated tokens under `calendar_token_secret_key(account_id)`.
    pub async fn exchange_calendar_code(
        &self,
        account_id: &str,
        expected_email: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OAuthTokens> {
        let client = self.require_official_oauth_client()?;
        let http = self.http_client()?;
        let mut tokens = oauth::exchange_code_without_saving(
            &http,
            self.network_log.as_ref(),
            "google_calendar",
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            code,
            code_verifier,
            redirect_uri,
        )
        .await?;

        if !token_has_calendar_scopes(&tokens) {
            return Err(HearthError::Provider {
                provider: "google_calendar".to_string(),
                message: "Google Calendar permission was not granted".to_string(),
            });
        }

        people::verify_token_email(
            &http,
            self.network_log.as_ref(),
            &self.config.api_base_url,
            &self.config.people_api_base_url,
            &self.config.calendar_api_base_url,
            &tokens,
            expected_email,
        )
        .await?;

        let key = calendar_token_secret_key(account_id);
        let has_new_refresh = tokens
            .refresh_token
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());

        if !has_new_refresh {
            let existing_isolated = oauth::load_tokens_at_key(self.secrets.as_ref(), &key).ok();
            let reusable_refresh = existing_isolated
                .as_ref()
                .filter(|existing| existing.is_official())
                .and_then(|existing| existing.refresh_token.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);

            if let Some(refresh_token) = reusable_refresh {
                tokens.refresh_token = Some(refresh_token);
            } else {
                return Err(HearthError::Provider {
                    provider: "google_calendar".to_string(),
                    message: "Google did not return a refresh token for Calendar access. Try granting access again, or remove Hearth Mail in your Google Account permissions and reconnect."
                        .to_string(),
                });
            }
        }

        oauth::save_tokens_at_key(self.secrets.as_ref(), &key, &tokens)?;
        Ok(tokens)
    }

    fn resolve_calendar_token_key(&self, account_id: &str) -> Option<(String, OAuthTokens)> {
        let main_key = token_secret_key(account_id);
        let main = oauth::load_tokens_at_key(self.secrets.as_ref(), &main_key)
            .ok()
            .filter(|t| t.is_official() && token_has_calendar_scopes(t))
            .map(|tokens| (main_key, tokens));
        if main.is_some() {
            return main;
        }
        let dedicated_key = calendar_token_secret_key(account_id);
        oauth::load_tokens_at_key(self.secrets.as_ref(), &dedicated_key)
            .ok()
            .filter(|t| t.is_official() && token_has_calendar_scopes(t))
            .map(|tokens| (dedicated_key, tokens))
    }

    /// Returns `true` when `account_id` has an official Google OAuth token (either the main
    /// sign-in token or a legacy isolated calendar token) with both required Calendar scopes.
    /// Legacy BYO tokens return `false`.
    pub fn has_calendar_authorization(&self, account_id: &str) -> bool {
        self.resolve_calendar_token_key(account_id).is_some()
    }

    /// Deletes the isolated Google Calendar token bundle for `account_id`, leaving Gmail
    /// mail and Contacts tokens untouched.
    pub fn delete_calendar_tokens(&self, account_id: &str) -> Result<()> {
        self.secrets
            .delete_secret(&calendar_token_secret_key(account_id))
    }

    /// Returns a fresh OAuth access token for Google Calendar for `account_id`, refreshing the
    /// official token bundle if expired or expiring within 60 seconds. Refuses legacy BYO
    /// tokens without making any network request.
    pub async fn get_valid_calendar_access_token(&self, account_id: &str) -> Result<String> {
        let Some((_, tokens)) = self.resolve_calendar_token_key(account_id) else {
            return Err(HearthError::AuthDeadToken {
                provider: "google_calendar".to_string(),
                reason: "Google Calendar permission missing; reconnect required".to_string(),
            });
        };
        let needs_refresh = tokens
            .expires_at
            .map(|exp| exp <= Utc::now() + ChronoDuration::seconds(60))
            .unwrap_or(false);
        if !needs_refresh && !tokens.access_token.trim().is_empty() {
            return Ok(tokens.access_token);
        }

        // Serialize refresh against concurrent Gmail/Calendar/People refreshes on the same account.
        let refresh_lock = self.quota.refresh_lock(account_id);
        let _guard = refresh_lock.lock().await;
        let Some((key, latest)) = self.resolve_calendar_token_key(account_id) else {
            return Err(HearthError::AuthDeadToken {
                provider: "google_calendar".to_string(),
                reason: "Google Calendar permission missing; reconnect required".to_string(),
            });
        };
        let still_needs_refresh = latest
            .expires_at
            .map(|exp| exp <= Utc::now() + ChronoDuration::seconds(60))
            .unwrap_or(false);
        if !still_needs_refresh && !latest.access_token.trim().is_empty() {
            return Ok(latest.access_token);
        }

        let client = self.require_official_oauth_client()?;
        let http = self.http_client()?;
        let refreshed = oauth::refresh_access_token_at_key(
            &http,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            "google_calendar",
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            &key,
        )
        .await?;
        if key == token_secret_key(account_id) {
            self.notify_token_refreshed(account_id);
        }
        Ok(refreshed.access_token)
    }

    /// Fetches saved Google Contacts (`people.connections.list`) for an official Google OAuth
    /// account, returning names and emails only.
    pub async fn fetch_google_people_contacts(
        &self,
        account: &Account,
    ) -> Result<Vec<hearth_core::contact_index::OptionalContactCard>> {
        let client = self.require_official_oauth_client()?;
        let http = self.http_client()?;
        let refresh_lock = self.quota.refresh_lock(&account.id);
        people::fetch_people_contacts_with_lock(
            &http,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            &self.config.people_api_base_url,
            &self.config.oauth_token_url,
            &client,
            &account.id,
            Some(refresh_lock.as_ref()),
        )
        .await
    }

    /// Performs initial sync (`sync_cursor == None`) or `history.list` incremental sync
    /// (`sync_cursor == Some(history_id)` with automatic HTTP 404 fallback to initial sync),
    /// returning both `SyncResult` and the fetched/deleted thread payloads.
    pub async fn sync_detailed(&self, account: &Account) -> Result<GmailSyncDetails> {
        let mut collected: Vec<FetchedThread> = Vec::new();
        let mut collect = |batch: Vec<FetchedThread>| -> Result<()> {
            collected.extend(batch);
            Ok(())
        };
        let mut details = self.sync_progressive(account, &mut collect).await?;
        details.fetched_threads = collected;
        Ok(details)
    }

    /// Same as [`Self::sync_detailed`], but hands fetched threads to `on_batch` as they arrive
    /// (newest first, in batches of `initial_sync_batch_size` during initial sync) so callers can
    /// persist and show them right away. The returned `fetched_threads` is always empty; deleted
    /// thread ids and the new sync cursor come back in the result once the whole sync finished.
    pub async fn sync_progressive(
        &self,
        account: &Account,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
    ) -> Result<GmailSyncDetails> {
        let mut noop_checkpoint = |_cursor: &str, _deleted: &[String]| Ok(());
        self.sync_progressive_with_checkpoint(account, on_batch, &mut noop_checkpoint)
            .await
    }

    /// Progressive sync that also invokes `on_checkpoint(history_id, deleted_thread_ids)` after
    /// each completed chronological slice of incremental history so interrupted catch-up syncs
    /// resume from the last persisted cursor instead of re-fetching already-synced threads.
    pub async fn sync_progressive_with_checkpoint(
        &self,
        account: &Account,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
        on_checkpoint: &mut (dyn FnMut(&str, &[String]) -> Result<()> + Send),
    ) -> Result<GmailSyncDetails> {
        let mut details = match account
            .sync_cursor
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(history_id) => {
                self.sync_incremental(account, history_id, on_batch, on_checkpoint)
                    .await?
            }
            None => self.sync_initial(account, on_batch).await?,
        };
        let remaining = std::mem::take(&mut details.fetched_threads);
        if !remaining.is_empty() {
            on_batch(remaining)?;
        }
        Ok(details)
    }

    async fn sync_initial(
        &self,
        account: &Account,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
    ) -> Result<GmailSyncDetails> {
        let mut thread_ids: Vec<String> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut latest_history_id: Option<String> = None;
        let mut page_token: Option<String> = None;

        loop {
            let remaining = self
                .config
                .initial_sync_max_threads
                .saturating_sub(thread_ids.len());
            if remaining == 0 {
                break;
            }
            // Gmail `threads.list` supports up to 500 IDs per 10-unit call.
            let page_size = remaining.min(500);
            let mut url = self.endpoint_url("/gmail/v1/users/me/threads")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("maxResults", &page_size.to_string());
                pairs.append_pair("includeSpamTrash", "false");
                if let Some(token) = page_token.as_deref() {
                    pairs.append_pair("pageToken", token);
                }
            }

            let resp = self
                .authed_request(
                    account,
                    NetworkLogPurpose::MailSync,
                    Method::GET,
                    url.as_str(),
                    None,
                    None,
                    quota_cost::THREADS_LIST,
                    QuotaPriority::Background,
                )
                .await?;

            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            let list: GmailThreadListResponse = serde_json::from_slice(&resp.body).map_err(|e| {
                HearthError::Serialization(format!("invalid Gmail threads.list response: {e}"))
            })?;

            for summary in list.threads.unwrap_or_default() {
                update_latest_history_id(&mut latest_history_id, summary.history_id.as_deref());
                if seen_ids.insert(summary.id.clone()) {
                    thread_ids.push(summary.id);
                }
            }

            page_token = list.next_page_token.filter(|t| !t.is_empty());
            if page_token.is_none() || thread_ids.len() >= self.config.initial_sync_max_threads {
                break;
            }
        }

        // Fetch threads progressively in newest-first batches via the shared per-account
        // `GmailQuotaManager` (using `format=metadata` by default + `/batch/gmail/v1` when
        // supported, falling back cleanly to quota-paced individual fetches).
        let batch_size = self.config.initial_sync_batch_size.max(1);
        let fetch_format = self.config.initial_sync_fetch_format;
        let mut threads_upserted = 0usize;
        let mut messages_upserted = 0usize;
        let mut batch_endpoint_supported = self.config.batch_max_requests > 1;

        for chunk in thread_ids.chunks(batch_size) {
            let fetched_pairs = self
                .fetch_threads_chunk(
                    account,
                    chunk,
                    fetch_format,
                    QuotaPriority::Background,
                    &mut batch_endpoint_supported,
                )
                .await?;

            let mut batch: Vec<FetchedThread> = Vec::with_capacity(fetched_pairs.len());
            for (fetched, hist) in fetched_pairs {
                update_latest_history_id(&mut latest_history_id, hist.as_deref());
                messages_upserted += fetched.messages.len();
                threads_upserted += 1;
                batch.push(fetched);
            }
            if !batch.is_empty() {
                on_batch(batch)?;
            }
        }

        // Lightweight capped Gmail SPAM fetch so pre-existing Gmail-filtered spam
        // populates the dedicated Spam carve-out without ever delaying or failing inbox sync.
        if self.config.spam_sync_max_threads > 0 {
            match self
                .fetch_recent_spam_threads(
                    account,
                    self.config.spam_sync_max_threads,
                    &seen_ids,
                )
                .await
            {
                Ok(spam_threads) if !spam_threads.is_empty() => {
                    for ft in &spam_threads {
                        messages_upserted += ft.messages.len();
                        threads_upserted += 1;
                    }
                    on_batch(spam_threads)?;
                }
                Ok(_) => {}
                // Propagate dead-token auth errors; tolerate transient spam fetch issues so
                // initial inbox sync still succeeds cleanly.
                Err(err) if err.is_auth_dead_token() => return Err(err),
                Err(_) => {}
            }
        }

        if latest_history_id.is_none() {
            latest_history_id = self.fetch_profile_history_id(account).await?;
        }

        let result = SyncResult {
            account_id: account.id.clone(),
            new_sync_cursor: latest_history_id,
            threads_upserted,
            messages_upserted,
            synced_at: Utc::now(),
        };

        Ok(GmailSyncDetails {
            result,
            fetched_threads: Vec::new(),
            deleted_thread_ids: Vec::new(),
        })
    }

    async fn sync_incremental(
        &self,
        account: &Account,
        start_history_id: &str,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
        on_checkpoint: &mut (dyn FnMut(&str, &[String]) -> Result<()> + Send),
    ) -> Result<GmailSyncDetails> {
        let mut latest_history_id: Option<String> = None;
        let mut last_checkpointed_cursor: Option<String> = Some(start_history_id.to_string());
        let mut page_token: Option<String> = None;
        let mut page_index = 0usize;
        let mut deleted_thread_ids = Vec::new();
        let mut threads_upserted = 0usize;
        let mut messages_upserted = 0usize;
        let batch_size = self.config.initial_sync_batch_size.max(1);
        let mut batch_endpoint_supported = self.config.batch_max_requests > 1;
        // Maps each fetched thread ID to the highest `historyId` already reflected by our fetch,
        // so cross-page `history.list` mutations newer than that snapshot are re-fetched instead
        // of silently skipped when `sync_cursor` advances.
        let mut fetched_history_bound: HashMap<String, u64> = HashMap::new();

        loop {
            let mut url = self.endpoint_url("/gmail/v1/users/me/history")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("startHistoryId", start_history_id);
                if let Some(token) = page_token.as_deref() {
                    pairs.append_pair("pageToken", token);
                }
            }

            let resp = self
                .authed_request(
                    account,
                    NetworkLogPurpose::MailSync,
                    Method::GET,
                    url.as_str(),
                    None,
                    None,
                    quota_cost::HISTORY_LIST,
                    QuotaPriority::Background,
                )
                .await?;

            if resp.status == 404 {
                // Expired or invalid historyId: fall back cleanly to full initial sync.
                return Box::pin(self.sync_initial(account, on_batch)).await;
            }
            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            let history: GmailHistoryListResponse =
                serde_json::from_slice(&resp.body).map_err(|e| {
                    HearthError::Serialization(format!("invalid Gmail history.list response: {e}"))
                })?;

            update_latest_history_id(&mut latest_history_id, history.history_id.as_deref());
            let page_history_bound = history
                .history_id
                .as_deref()
                .and_then(|s| s.parse::<u64>().ok());
            let next_page_token = history.next_page_token.filter(|t| !t.is_empty());
            let records = history.history.unwrap_or_default();

            // Extract unique thread IDs per chronological history record (preserving record
            // boundaries so a single historyId is never split across two cursor checkpoints).
            let mut page_records: Vec<(Option<String>, Vec<String>)> =
                Vec::with_capacity(records.len());
            let mut page_unique_ids: HashSet<String> = HashSet::new();
            for record in records {
                update_latest_history_id(&mut latest_history_id, record.id.as_deref());
                let rec_history_id = record.id.as_deref().and_then(|s| s.parse::<u64>().ok());
                let mut rec_ids: Vec<String> = Vec::new();
                let mut rec_seen: HashSet<String> = HashSet::new();
                let mut push_tid = |tid: String| {
                    let already_covered = rec_history_id.is_some_and(|rid| {
                        fetched_history_bound
                            .get(&tid)
                            .is_some_and(|&bound| rid <= bound)
                    });
                    if !already_covered && rec_seen.insert(tid.clone()) {
                        page_unique_ids.insert(tid.clone());
                        rec_ids.push(tid);
                    }
                };
                for msg in record.messages.unwrap_or_default() {
                    if let Some(tid) = msg.thread_id {
                        push_tid(tid);
                    }
                }
                for item in record.messages_added.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        push_tid(tid);
                    }
                }
                for item in record.labels_added.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        push_tid(tid);
                    }
                }
                for item in record.labels_removed.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        push_tid(tid);
                    }
                }
                for item in record.messages_deleted.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        push_tid(tid);
                    }
                }
                page_records.push((record.id, rec_ids));
            }

            // Use `format=full` only for small single-page incremental updates (e.g. routine
            // 10s polls); multi-day catch-ups use lean `format=metadata` and hydrate on open.
            let fetch_format = if page_index == 0
                && next_page_token.is_none()
                && page_unique_ids.len() <= INCREMENTAL_FULL_FORMAT_THRESHOLD
            {
                GmailFetchFormat::Full
            } else {
                GmailFetchFormat::Metadata
            };

            let mut slice_ids: Vec<String> = Vec::new();
            let mut slice_seen: HashSet<String> = HashSet::new();
            let mut slice_cursor: Option<String> = None;
            let total_records = page_records.len();

            for idx in 0..total_records {
                let rec_id = page_records[idx].0.clone();
                let rec_ids = std::mem::take(&mut page_records[idx].1);
                let rec_history_id = rec_id.as_deref().and_then(|s| s.parse::<u64>().ok());
                update_latest_history_id(&mut slice_cursor, rec_id.as_deref());
                for tid in rec_ids {
                    let already_covered = rec_history_id.is_some_and(|rid| {
                        fetched_history_bound
                            .get(&tid)
                            .is_some_and(|&bound| rid <= bound)
                    });
                    if !already_covered && slice_seen.insert(tid.clone()) {
                        slice_ids.push(tid);
                    }
                }

                // Never split consecutive records that share the same `historyId` across two checkpoints.
                let same_as_next = rec_id.is_some()
                    && page_records
                        .get(idx + 1)
                        .is_some_and(|(next_id, _)| next_id == &rec_id);
                let is_last = idx + 1 == total_records;
                if (slice_ids.len() < batch_size && !is_last) || same_as_next {
                    continue;
                }

                let mut slice_deleted = Vec::new();
                if !slice_ids.is_empty() {
                    let (fetched_pairs, not_found_ids) = self
                        .fetch_threads_chunk_with_not_found(
                            account,
                            &slice_ids,
                            fetch_format,
                            QuotaPriority::Background,
                            &mut batch_endpoint_supported,
                        )
                        .await?;

                    slice_deleted = not_found_ids;
                    deleted_thread_ids.extend(slice_deleted.iter().cloned());

                    let slice_bound = slice_cursor
                        .as_deref()
                        .and_then(|s| s.parse::<u64>().ok());
                    let base_bound = match (page_history_bound, slice_bound) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        (a, b) => a.or(b),
                    };

                    let mut batch = Vec::with_capacity(fetched_pairs.len());
                    for (fetched, hist) in fetched_pairs {
                        update_latest_history_id(&mut latest_history_id, hist.as_deref());
                        let thread_hist = hist.as_deref().and_then(|s| s.parse::<u64>().ok());
                        let effective_bound = match (base_bound, thread_hist) {
                            (Some(a), Some(b)) => Some(a.max(b)),
                            (a, b) => a.or(b),
                        };
                        if let Some(bound) = effective_bound {
                            fetched_history_bound
                                .entry(fetched.thread.provider_thread_id.clone())
                                .and_modify(|cur| *cur = (*cur).max(bound))
                                .or_insert(bound);
                        }
                        messages_upserted += fetched.messages.len();
                        threads_upserted += 1;
                        batch.push(fetched);
                    }
                    if let Some(bound) = base_bound {
                        for tid in &slice_deleted {
                            fetched_history_bound
                                .entry(tid.clone())
                                .and_modify(|cur| *cur = (*cur).max(bound))
                                .or_insert(bound);
                        }
                    }
                    if !batch.is_empty() {
                        on_batch(batch)?;
                    }
                    slice_ids.clear();
                    slice_seen.clear();
                }

                if let Some(cursor) = slice_cursor.as_deref() {
                    let before = last_checkpointed_cursor.clone();
                    update_latest_history_id(&mut last_checkpointed_cursor, Some(cursor));
                    if last_checkpointed_cursor != before || !slice_deleted.is_empty() {
                        let effective = last_checkpointed_cursor.as_deref().unwrap_or(cursor);
                        on_checkpoint(effective, &slice_deleted)?;
                    }
                }
            }

            page_token = next_page_token;
            page_index += 1;
            if page_token.is_none() {
                break;
            }
        }

        let result = SyncResult {
            account_id: account.id.clone(),
            new_sync_cursor: Some(
                latest_history_id.unwrap_or_else(|| start_history_id.to_string()),
            ),
            threads_upserted,
            messages_upserted,
            synced_at: Utc::now(),
        };

        Ok(GmailSyncDetails {
            result,
            fetched_threads: Vec::new(),
            deleted_thread_ids,
        })
    }

    /// Lists Gmail thread IDs currently carrying the `INBOX` label (up to 500 IDs per 10-unit page)
    /// using `QuotaPriority::Background`. Designed for the idempotent one-time archive repair job (#121).
    pub async fn list_inbox_thread_ids(
        &self,
        account: &Account,
        max_pages: usize,
    ) -> Result<HashSet<String>> {
        let mut ids = HashSet::new();
        if max_pages == 0 {
            return Ok(ids);
        }
        let mut page_token: Option<String> = None;

        for _ in 0..max_pages {
            let mut url = self.endpoint_url("/gmail/v1/users/me/threads")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("labelIds", "INBOX");
                pairs.append_pair("includeSpamTrash", "false");
                pairs.append_pair("maxResults", "500");
                if let Some(token) = page_token.as_deref() {
                    pairs.append_pair("pageToken", token);
                }
            }

            let resp = self
                .authed_request(
                    account,
                    NetworkLogPurpose::MailSync,
                    Method::GET,
                    url.as_str(),
                    None,
                    None,
                    quota_cost::THREADS_LIST,
                    QuotaPriority::Background,
                )
                .await?;

            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            let list: GmailThreadListResponse = serde_json::from_slice(&resp.body).map_err(|e| {
                HearthError::Serialization(format!("invalid Gmail inbox threads.list response: {e}"))
            })?;

            for summary in list.threads.unwrap_or_default() {
                ids.insert(summary.id);
            }

            page_token = list.next_page_token.filter(|t| !t.is_empty());
            if page_token.is_none() {
                break;
            }
        }

        Ok(ids)
    }

    /// Pushes an idempotent Gmail `Archive` (`removeLabelIds: ["INBOX"]`) for `provider_thread_id`
    /// at `QuotaPriority::Background` (for the #121 one-time archive repair job).
    ///
    /// Returns `Ok(())` when the thread is archived or already absent on the server (HTTP 404).
    pub async fn archive_thread_background(
        &self,
        account: &Account,
        provider_thread_id: &str,
    ) -> Result<()> {
        let tid = validate_gmail_id(strip_account_prefix(&account.id, provider_thread_id))?;
        match self
            .modify_thread_labels_with_priority(
                account,
                tid,
                &[],
                &["INBOX".to_string()],
                QuotaPriority::Background,
            )
            .await
        {
            Ok(()) | Err(HearthError::NotFound(_)) => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Performs a one-time 30-day Sent backfill (`labelIds=SENT`, `q=newer_than:30d`, capped at
    /// [`SENT_BACKFILL_MAX_THREADS`] newest threads) at [`QuotaPriority::Background`], returning
    /// all fetched threads. Works even when `account.sync_cursor` is already set.
    pub async fn backfill_sent_threads(&self, account: &Account) -> Result<Vec<FetchedThread>> {
        let mut collected: Vec<FetchedThread> = Vec::new();
        let mut collect = |batch: Vec<FetchedThread>| -> Result<()> {
            collected.extend(batch);
            Ok(())
        };
        let _ = self
            .backfill_sent_threads_progressive(account, &mut collect)
            .await?;
        Ok(collected)
    }

    /// Progressive variant of [`Self::backfill_sent_threads`] that streams batches of fetched Sent
    /// threads to `on_batch` as they arrive using [`QuotaPriority::Background`].
    ///
    /// Ignores `account.sync_cursor` so existing accounts with a history cursor are still
    /// backfilled, and returns `Err` on failure without partial completion so callers can retry on
    /// the next launch without marking backfill complete.
    pub async fn backfill_sent_threads_progressive(
        &self,
        account: &Account,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
    ) -> Result<GmailSentBackfillResult> {
        let empty_skip = HashSet::new();
        self.backfill_sent_threads_progressive_skipping(account, &empty_skip, on_batch)
            .await
    }

    /// Same as [`Self::backfill_sent_threads_progressive`], skipping any provider thread IDs
    /// already cached locally so an interrupted backfill does not re-fetch completed threads.
    pub async fn backfill_sent_threads_progressive_skipping(
        &self,
        account: &Account,
        skip_provider_thread_ids: &HashSet<String>,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
    ) -> Result<GmailSentBackfillResult> {
        self.backfill_sent_threads_progressive_with_limits_and_skip(
            account,
            SENT_BACKFILL_DAYS,
            SENT_BACKFILL_MAX_THREADS,
            skip_provider_thread_ids,
            on_batch,
        )
        .await
    }

    /// Configurable variant of [`Self::backfill_sent_threads_progressive`] allowing explicit
    /// lookback `days` and `max_threads` cap.
    pub async fn backfill_sent_threads_progressive_with_limits(
        &self,
        account: &Account,
        days: u32,
        max_threads: usize,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
    ) -> Result<GmailSentBackfillResult> {
        let empty_skip = HashSet::new();
        self.backfill_sent_threads_progressive_with_limits_and_skip(
            account,
            days,
            max_threads,
            &empty_skip,
            on_batch,
        )
        .await
    }

    async fn backfill_sent_threads_progressive_with_limits_and_skip(
        &self,
        account: &Account,
        days: u32,
        max_threads: usize,
        skip_provider_thread_ids: &HashSet<String>,
        on_batch: &mut (dyn FnMut(Vec<FetchedThread>) -> Result<()> + Send),
    ) -> Result<GmailSentBackfillResult> {
        if max_threads == 0 {
            return Ok(GmailSentBackfillResult {
                account_id: account.id.clone(),
                threads_fetched: 0,
                messages_fetched: 0,
                completed_at: Utc::now(),
            });
        }

        let query = format!("newer_than:{}d", days.max(1));
        let mut thread_ids: Vec<String> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut page_token: Option<String> = None;

        loop {
            let remaining = max_threads.saturating_sub(thread_ids.len());
            if remaining == 0 {
                break;
            }
            let page_size = remaining.min(500);
            let mut url = self.endpoint_url("/gmail/v1/users/me/threads")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("labelIds", "SENT");
                pairs.append_pair("q", &query);
                pairs.append_pair("includeSpamTrash", "false");
                pairs.append_pair("maxResults", &page_size.to_string());
                if let Some(token) = page_token.as_deref() {
                    pairs.append_pair("pageToken", token);
                }
            }

            let resp = self
                .authed_request(
                    account,
                    NetworkLogPurpose::MailSync,
                    Method::GET,
                    url.as_str(),
                    None,
                    None,
                    quota_cost::THREADS_LIST,
                    QuotaPriority::Background,
                )
                .await?;

            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            let list: GmailThreadListResponse = serde_json::from_slice(&resp.body).map_err(|e| {
                HearthError::Serialization(format!("invalid Gmail sent threads.list response: {e}"))
            })?;

            for summary in list.threads.unwrap_or_default() {
                if seen_ids.insert(summary.id.clone())
                    && !skip_provider_thread_ids.contains(&summary.id)
                {
                    thread_ids.push(summary.id);
                    if thread_ids.len() >= max_threads {
                        break;
                    }
                }
            }

            page_token = list.next_page_token.filter(|t| !t.is_empty());
            if page_token.is_none() || thread_ids.len() >= max_threads {
                break;
            }
        }

        let batch_size = self.config.initial_sync_batch_size.max(1);
        let fetch_format = self.config.initial_sync_fetch_format;
        let mut batch_endpoint_supported = self.config.batch_max_requests > 1;
        let mut threads_fetched = 0usize;
        let mut messages_fetched = 0usize;

        for chunk in thread_ids.chunks(batch_size) {
            let (fetched_pairs, _not_found) = self
                .fetch_threads_chunk_with_not_found(
                    account,
                    chunk,
                    fetch_format,
                    QuotaPriority::Background,
                    &mut batch_endpoint_supported,
                )
                .await?;

            let mut batch: Vec<FetchedThread> = Vec::with_capacity(fetched_pairs.len());
            for (fetched, _hist) in fetched_pairs {
                messages_fetched += fetched.messages.len();
                threads_fetched += 1;
                batch.push(fetched);
            }
            if !batch.is_empty() {
                on_batch(batch)?;
            }
        }

        Ok(GmailSentBackfillResult {
            account_id: account.id.clone(),
            threads_fetched,
            messages_fetched,
            completed_at: Utc::now(),
        })
    }

    /// Lists up to `max_threads` recent Gmail thread IDs carrying the `"SPAM"` label.
    pub async fn list_spam_thread_ids(
        &self,
        account: &Account,
        max_threads: usize,
    ) -> Result<Vec<String>> {
        let cap = max_threads.min(100);
        if cap == 0 {
            return Ok(Vec::new());
        }
        let mut url = self.endpoint_url("/gmail/v1/users/me/threads")?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("labelIds", hearth_core::types::GMAIL_SPAM_LABEL);
            pairs.append_pair("includeSpamTrash", "true");
            pairs.append_pair("maxResults", &cap.to_string());
        }

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                quota_cost::THREADS_LIST,
                QuotaPriority::Background,
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let list: GmailThreadListResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail spam threads.list response: {e}"))
        })?;

        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        for summary in list.threads.unwrap_or_default() {
            if seen.insert(summary.id.clone()) {
                ids.push(summary.id);
                if ids.len() >= cap {
                    break;
                }
            }
        }
        Ok(ids)
    }

    /// Best-effort capped fetch of recent Gmail `"SPAM"` threads, skipping any
    /// `provider_thread_id` already present in `skip_provider_thread_ids`.
    /// Only returns threads whose fetched Gmail labels actually include `"SPAM"`.
    pub async fn fetch_recent_spam_threads(
        &self,
        account: &Account,
        max_threads: usize,
        skip_provider_thread_ids: &HashSet<String>,
    ) -> Result<Vec<FetchedThread>> {
        let candidate_ids: Vec<String> = self
            .list_spam_thread_ids(account, max_threads)
            .await?
            .into_iter()
            .filter(|tid| !skip_provider_thread_ids.contains(tid))
            .collect();
        if candidate_ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut batch_supported = self.config.batch_max_requests > 1;
        let fetched_pairs = self
            .fetch_threads_chunk(
                account,
                &candidate_ids,
                self.config.initial_sync_fetch_format,
                QuotaPriority::Background,
                &mut batch_supported,
            )
            .await?;

        let mut out = Vec::new();
        for (fetched, _hist) in fetched_pairs {
            let has_spam = fetched
                .thread
                .label_ids
                .iter()
                .any(|l| l == hearth_core::types::GMAIL_SPAM_LABEL);
            if has_spam && !fetched.thread.is_trashed {
                out.push(fetched);
            }
        }
        Ok(out)
    }

    async fn fetch_profile_history_id(&self, account: &Account) -> Result<Option<String>> {
        let url = self.endpoint_url("/gmail/v1/users/me/profile")?;
        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                quota_cost::PROFILE_GET,
                QuotaPriority::Background,
            )
            .await?;
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }
        let profile: GmailProfileResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail profile response: {e}"))
        })?;
        Ok(profile.history_id)
    }

    fn thread_get_path_and_query(tid: &str, format: GmailFetchFormat) -> String {
        match format {
            GmailFetchFormat::Full => format!("/gmail/v1/users/me/threads/{tid}?format=full"),
            GmailFetchFormat::Metadata => {
                let mut path = format!("/gmail/v1/users/me/threads/{tid}?format=metadata");
                for hdr in METADATA_SYNC_HEADERS {
                    path.push_str("&metadataHeaders=");
                    path.push_str(hdr);
                }
                path
            }
        }
    }

    async fn fetch_thread_with_format(
        &self,
        account: &Account,
        provider_thread_id: &str,
        format: GmailFetchFormat,
        priority: QuotaPriority,
    ) -> Result<(FetchedThread, Option<String>)> {
        let tid = validate_gmail_id(strip_account_prefix(&account.id, provider_thread_id))?;
        let path_and_query = Self::thread_get_path_and_query(tid, format);
        let url = self.endpoint_url(&path_and_query)?;

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                quota_cost::THREADS_GET,
                priority,
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail thread '{tid}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let raw_thread: GmailThreadResource = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail thread response: {e}"))
        })?;
        let history_id = raw_thread.history_id.clone();
        let fetched = gmail_thread_to_fetched(account, raw_thread)?;
        Ok((fetched, history_id))
    }

    async fn fetch_threads_chunk(
        &self,
        account: &Account,
        thread_ids: &[String],
        format: GmailFetchFormat,
        priority: QuotaPriority,
        batch_endpoint_supported: &mut bool,
    ) -> Result<Vec<(FetchedThread, Option<String>)>> {
        let (fetched, _not_found) = self
            .fetch_threads_chunk_with_not_found(
                account,
                thread_ids,
                format,
                priority,
                batch_endpoint_supported,
            )
            .await?;
        Ok(fetched)
    }

    async fn fetch_threads_chunk_with_not_found(
        &self,
        account: &Account,
        thread_ids: &[String],
        format: GmailFetchFormat,
        priority: QuotaPriority,
        batch_endpoint_supported: &mut bool,
    ) -> Result<(Vec<(FetchedThread, Option<String>)>, Vec<String>)> {
        if thread_ids.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }

        let format_cap = match format {
            GmailFetchFormat::Full => FULL_FORMAT_BATCH_MAX_REQUESTS,
            GmailFetchFormat::Metadata => GMAIL_BATCH_HARD_LIMIT,
        };
        let configured_max_batch = self
            .config
            .batch_max_requests
            .min(GMAIL_BATCH_HARD_LIMIT)
            .min(format_cap);

        if *batch_endpoint_supported && configured_max_batch > 1 && thread_ids.len() > 1 {
            let mut all_fetched = Vec::with_capacity(thread_ids.len());
            let mut all_not_found = Vec::new();
            let mut cursor = 0usize;

            while cursor < thread_ids.len() {
                let remaining = thread_ids.len() - cursor;
                let effective_batch = self
                    .quota
                    .effective_batch_size(&account.id, configured_max_batch)
                    .min(remaining)
                    .max(1);
                if effective_batch == 1 {
                    let (fetched, not_found) = self
                        .fetch_threads_individually(
                            account,
                            &thread_ids[cursor..cursor + 1],
                            format,
                            priority,
                        )
                        .await?;
                    all_fetched.extend(fetched);
                    all_not_found.extend(not_found);
                    cursor += 1;
                    continue;
                }
                let sub_chunk = &thread_ids[cursor..cursor + effective_batch];
                match self
                    .fetch_threads_via_batch(account, sub_chunk, format, priority)
                    .await
                {
                    Ok(Some((fetched, not_found))) => {
                        all_fetched.extend(fetched);
                        all_not_found.extend(not_found);
                        cursor += effective_batch;
                    }
                    Ok(None) => {
                        *batch_endpoint_supported = false;
                        let (fetched, not_found) = self
                            .fetch_threads_individually(
                                account,
                                &thread_ids[cursor..],
                                format,
                                priority,
                            )
                            .await?;
                        all_fetched.extend(fetched);
                        all_not_found.extend(not_found);
                        break;
                    }
                    Err(err) => return Err(err),
                }
            }

            return Ok((all_fetched, all_not_found));
        }

        self.fetch_threads_individually(account, thread_ids, format, priority)
            .await
    }

    /// Executes `POST /batch/gmail/v1` multipart requests for `thread_ids`, charging the
    /// exact combined Gmail unit cost (`10 * len`) and retrying ONLY per-part 429/403-quota
    /// failures with AIMD-shrunk batch slices and jittered backoff.
    ///
    /// Returns `Ok(None)` when the server returns HTTP 404/405 for `/batch/gmail/v1` so callers
    /// can fall back transparently to individual `threads.get` calls.
    async fn fetch_threads_via_batch(
        &self,
        account: &Account,
        thread_ids: &[String],
        format: GmailFetchFormat,
        priority: QuotaPriority,
    ) -> Result<Option<(Vec<(FetchedThread, Option<String>)>, Vec<String>)>> {
        let normalized_ids: Vec<String> = thread_ids
            .iter()
            .map(|id| {
                validate_gmail_id(strip_account_prefix(&account.id, id)).map(ToString::to_string)
            })
            .collect::<Result<Vec<_>>>()?;

        enum BatchItemOutcome {
            Fetched(Box<FetchedThread>, Option<String>),
            NotFound,
        }

        let mut results: Vec<Option<BatchItemOutcome>> =
            (0..normalized_ids.len()).map(|_| None).collect();
        let mut pending: Vec<usize> = (0..normalized_ids.len()).collect();
        let mut batch_throttle_count = 0usize;
        let mut sub_slice_attempt = 0usize;
        let max_batch_retries = self
            .config
            .rate_limit_max_retries
            .min(MAX_BATCH_INLINE_RETRIES);
        let mut refreshed_inner_401 = false;
        let url = self.endpoint_url("/batch/gmail/v1")?;

        while !pending.is_empty() {
            let format_cap = match format {
                GmailFetchFormat::Full => FULL_FORMAT_BATCH_MAX_REQUESTS,
                GmailFetchFormat::Metadata => normalized_ids.len().max(1),
            };
            let take = self
                .quota
                .effective_batch_size(&account.id, normalized_ids.len().min(format_cap))
                .min(pending.len())
                .max(1);
            let active: Vec<usize> = pending[..take].to_vec();
            let rest: Vec<usize> = pending[take..].to_vec();

            let sub_requests: Vec<BatchSubRequest> = active
                .iter()
                .map(|&idx| BatchSubRequest {
                    content_id: format!("item-{idx}"),
                    method: "GET".to_string(),
                    path_and_query: Self::thread_get_path_and_query(&normalized_ids[idx], format),
                })
                .collect();

            let (req_ct, req_body) = build_multipart_batch_request(&sub_requests);
            let sub_count = active.len();
            let batch_cost = quota_cost::THREADS_GET.saturating_mul(sub_count as u32);
            let resp = self
                .authed_request_with_initial_attempt(
                    account,
                    NetworkLogPurpose::MailSync,
                    Method::POST,
                    url.as_str(),
                    Some(&req_ct),
                    Some(req_body),
                    batch_cost,
                    priority,
                    sub_slice_attempt,
                )
                .await?;

            if resp.status == 404 || resp.status == 405 {
                return Ok(None);
            }
            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            let resp_ct = resp.content_type.as_deref().ok_or_else(|| {
                HearthError::Serialization(
                    "Gmail batch response missing Content-Type header".to_string(),
                )
            })?;
            let sub_responses =
                parse_multipart_batch_response(resp_ct, &resp.body, self.quota.clock().utc_now())
                    .map_err(|e| {
                        HearthError::Serialization(format!("invalid Gmail batch response: {e}"))
                    })?;

            let mut by_content_id: HashMap<String, usize> = HashMap::with_capacity(active.len());
            for &idx in &active {
                by_content_id.insert(format!("item-{idx}"), idx);
            }

            let mut rate_limited_indices: Vec<usize> = Vec::new();
            let mut unauthorized_indices: Vec<usize> = Vec::new();
            let mut max_retry_after: Option<u64> = None;
            let mut sample_rate_limit_status = 429u16;
            let mut sample_rate_limit_body: Vec<u8> = Vec::new();

            for (pos, sub) in sub_responses.into_iter().enumerate() {
                let idx = sub
                    .content_id
                    .as_deref()
                    .and_then(|cid| by_content_id.get(cid).copied())
                    .or_else(|| active.get(pos).copied());
                let Some(idx) = idx else {
                    continue;
                };

                if (200..300).contains(&sub.status) {
                    let raw_thread: GmailThreadResource =
                        serde_json::from_slice(&sub.body).map_err(|e| {
                            HearthError::Serialization(format!(
                                "invalid Gmail batch thread response: {e}"
                            ))
                        })?;
                    let hist = raw_thread.history_id.clone();
                    let fetched = gmail_thread_to_fetched(account, raw_thread)?;
                    results[idx] = Some(BatchItemOutcome::Fetched(Box::new(fetched), hist));
                } else if sub.status == 404 {
                    results[idx] = Some(BatchItemOutcome::NotFound);
                } else if sub.status == 401 {
                    unauthorized_indices.push(idx);
                } else if is_gmail_rate_limit_response(sub.status, &sub.body) {
                    rate_limited_indices.push(idx);
                    if let Some(secs) = sub.retry_after_secs {
                        max_retry_after = Some(max_retry_after.map_or(secs, |cur| cur.max(secs)));
                    }
                    sample_rate_limit_status = sub.status;
                    sample_rate_limit_body = sub.body;
                } else {
                    return Err(self.api_error(sub.status, &sub.body, sub.retry_after_secs));
                }
            }

            if !unauthorized_indices.is_empty() {
                if !refreshed_inner_401 && self.has_refresh_token(&account.id)? {
                    let _ = self.refresh_token_serialized(&account.id, None).await?;
                    refreshed_inner_401 = true;
                    let mut next_pending = unauthorized_indices;
                    next_pending.extend(rate_limited_indices);
                    next_pending.extend(rest);
                    pending = next_pending;
                    continue;
                }
                return Err(HearthError::AuthDeadToken {
                    provider: self.id().to_string(),
                    reason: "Gmail batch request returned HTTP 401; reconnect required".to_string(),
                });
            }

            if !rate_limited_indices.is_empty() {
                let backoff = self.quota.compute_backoff(
                    self.config.rate_limit_base_backoff,
                    sub_slice_attempt,
                    max_retry_after,
                );
                self.quota
                    .record_batch_rate_limit(&account.id, backoff, sub_count);

                // Record partial-batch throttling explicitly in What Left My Mac since the
                // outer HTTP batch wrapper returned 200 OK while inner sub-items hit 403/429.
                let reason_suffix = extract_gmail_error_reason(&sample_rate_limit_body)
                    .map(|r| format!(" [{r}]"))
                    .unwrap_or_default();
                let throttle_msg = match max_retry_after {
                    Some(secs) => format!(
                        "HTTP {sample_rate_limit_status} (rate limited{reason_suffix}; {} of {sub_count} batch items throttled, Retry-After {secs}s)",
                        rate_limited_indices.len()
                    ),
                    None => format!(
                        "HTTP {sample_rate_limit_status} (rate limited{reason_suffix}; {} of {sub_count} batch items throttled)",
                        rate_limited_indices.len()
                    ),
                };
                let _ = self.network_log.record(NetworkLogEntry {
                    id: Uuid::new_v4().to_string(),
                    purpose: NetworkLogPurpose::MailSync,
                    provider_id: self.id().to_string(),
                    method: "POST".to_string(),
                    host: url.host_str().unwrap_or("gmail.googleapis.com").to_string(),
                    path: url.path().to_string(),
                    status_code: Some(sample_rate_limit_status),
                    bytes_sent: 0,
                    bytes_received: 0,
                    duration_ms: 0,
                    user_approved: true,
                    error: Some(throttle_msg),
                    throttled: true,
                    retry_attempt: (sub_slice_attempt > 0).then_some(sub_slice_attempt as u32),
                    repair_count: None,
                    created_at: Utc::now(),
                });

                if batch_throttle_count < max_batch_retries && backoff <= Duration::from_secs(64) {
                    batch_throttle_count += 1;
                    sub_slice_attempt += 1;
                    if !backoff.is_zero() {
                        self.quota.clock().sleep(backoff).await;
                    }
                    let mut next_pending = rate_limited_indices;
                    next_pending.extend(rest);
                    pending = next_pending;
                    continue;
                }
                let retry_secs = ceil_duration_secs(backoff)
                    .max(max_retry_after.unwrap_or(1))
                    .max(1);
                return Err(self.rate_limit_error(
                    sample_rate_limit_status,
                    &sample_rate_limit_body,
                    retry_secs,
                ));
            }

            self.quota.record_success(&account.id);
            sub_slice_attempt = 0;
            pending = rest;
        }

        let mut fetched = Vec::with_capacity(normalized_ids.len());
        let mut not_found = Vec::new();
        for (idx, item) in results.into_iter().enumerate() {
            match item {
                Some(BatchItemOutcome::Fetched(thread, hist)) => fetched.push((*thread, hist)),
                Some(BatchItemOutcome::NotFound) => not_found.push(normalized_ids[idx].clone()),
                None => {}
            }
        }
        Ok(Some((fetched, not_found)))
    }

    async fn fetch_threads_individually(
        &self,
        account: &Account,
        thread_ids: &[String],
        format: GmailFetchFormat,
        priority: QuotaPriority,
    ) -> Result<(Vec<(FetchedThread, Option<String>)>, Vec<String>)> {
        let concurrency = self
            .config
            .initial_sync_concurrency
            .max(1)
            .min(self.config.quota.max_in_flight_per_account.max(1));
        let owned_ids: Vec<String> = thread_ids.to_vec();
        let mut fetches = stream::iter(owned_ids)
            .map(|tid| async move {
                let res = self
                    .fetch_thread_with_format(account, &tid, format, priority)
                    .await;
                (tid, res)
            })
            .buffered(concurrency);

        let mut fetched = Vec::with_capacity(thread_ids.len());
        let mut not_found = Vec::new();
        while let Some((tid, outcome)) = fetches.next().await {
            match outcome {
                Ok(pair) => fetched.push(pair),
                Err(HearthError::NotFound(_)) => not_found.push(tid),
                Err(err) => return Err(err),
            }
        }
        Ok((fetched, not_found))
    }

    async fn modify_thread_labels(
        &self,
        account: &Account,
        thread_id: &str,
        add_labels: &[String],
        remove_labels: &[String],
    ) -> Result<()> {
        self.modify_thread_labels_with_priority(
            account,
            thread_id,
            add_labels,
            remove_labels,
            QuotaPriority::Interactive,
        )
        .await
    }

    async fn modify_thread_labels_with_priority(
        &self,
        account: &Account,
        thread_id: &str,
        add_labels: &[String],
        remove_labels: &[String],
        priority: QuotaPriority,
    ) -> Result<()> {
        let tid = validate_gmail_id(thread_id)?;
        let path = format!("/gmail/v1/users/me/threads/{tid}/modify");
        let url = self.endpoint_url(&path)?;
        let payload = json!({
            "addLabelIds": add_labels,
            "removeLabelIds": remove_labels,
        });
        let body = serde_json::to_vec(&payload)
            .map_err(|e| HearthError::Serialization(e.to_string()))?;

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailMutation,
                Method::POST,
                url.as_str(),
                Some("application/json"),
                Some(body),
                quota_cost::THREADS_MODIFY,
                priority,
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail thread '{tid}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }
        Ok(())
    }

    async fn post_thread_action(
        &self,
        account: &Account,
        thread_id: &str,
        action: &str,
    ) -> Result<()> {
        let tid = validate_gmail_id(thread_id)?;
        let path = format!("/gmail/v1/users/me/threads/{tid}/{action}");
        let url = self.endpoint_url(&path)?;
        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailMutation,
                Method::POST,
                url.as_str(),
                Some("application/json"),
                Some(b"{}".to_vec()),
                quota_cost::THREADS_TRASH,
                QuotaPriority::Interactive,
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail thread '{tid}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn authed_request(
        &self,
        account: &Account,
        purpose: NetworkLogPurpose,
        method: Method,
        url_str: &str,
        content_type: Option<&str>,
        body: Option<Vec<u8>>,
        quota_units: u32,
        priority: QuotaPriority,
    ) -> Result<HttpResponse> {
        self.authed_request_with_initial_attempt(
            account,
            purpose,
            method,
            url_str,
            content_type,
            body,
            quota_units,
            priority,
            0,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn authed_request_with_initial_attempt(
        &self,
        account: &Account,
        purpose: NetworkLogPurpose,
        method: Method,
        url_str: &str,
        content_type: Option<&str>,
        body: Option<Vec<u8>>,
        quota_units: u32,
        priority: QuotaPriority,
        initial_attempt: usize,
    ) -> Result<HttpResponse> {
        // Never auto-retry MailSend (Hard Rule #1 / send safety outbox handles send outcomes).
        let (max_rate_limit_retries, max_inline_wait) = match purpose {
            NetworkLogPurpose::MailSend => (0, Duration::from_secs(10)),
            NetworkLogPurpose::MailMutation => (
                self.config.rate_limit_mutation_max_retries,
                Duration::from_secs(16),
            ),
            _ => (self.config.rate_limit_max_retries, Duration::from_secs(64)),
        };

        let mut token = self.valid_access_token(&account.id).await?;
        let mut refreshed_token = false;
        let mut attempt = initial_attempt;

        loop {
            let lease = self
                .quota
                .acquire(&account.id, quota_units, priority, max_inline_wait)
                .await
                .map_err(|cooldown| HearthError::RateLimited {
                    provider: self.id().to_string(),
                    retry_after_secs: cooldown.retry_after_secs,
                    message: format!(
                        "Gmail rate-limit cooldown active; retry after {}s",
                        cooldown.retry_after_secs
                    ),
                })?;

            let body_len = body.as_ref().map_or(0, Vec::len);
            let http = self.http_client_for_request(purpose, body_len)?;
            let resp = execute_logged_request(
                &http,
                self.network_log.as_ref(),
                LoggedRequest {
                    provider_id: self.id(),
                    purpose,
                    method: method.clone(),
                    url: url_str,
                    bearer_token: Some(&token),
                    content_type,
                    body: body.clone(),
                    retry_attempt: (attempt > 0).then_some(attempt as u32),
                },
            )
            .await;

            // Release the concurrency slot immediately before any refresh or backoff sleep.
            drop(lease);

            let resp = resp?;

            if resp.status == 401 {
                if !refreshed_token && self.has_refresh_token(&account.id)? {
                    token = self
                        .refresh_token_serialized(&account.id, Some(&token))
                        .await?;
                    refreshed_token = true;
                    continue;
                }
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            if is_gmail_rate_limit_response(resp.status, &resp.body) {
                let backoff = self.quota.compute_backoff(
                    self.config.rate_limit_base_backoff,
                    attempt,
                    resp.retry_after_secs,
                );
                if url_str.contains("/batch/gmail/v1") {
                    let approx_items =
                        (quota_units / quota_cost::THREADS_GET.max(1)).max(1) as usize;
                    self.quota
                        .record_batch_rate_limit(&account.id, backoff, approx_items);
                } else {
                    self.quota.record_rate_limit(&account.id, backoff);
                }

                if attempt < max_rate_limit_retries && backoff <= max_inline_wait {
                    attempt += 1;
                    if !backoff.is_zero() {
                        self.quota.clock().sleep(backoff).await;
                    }
                    continue;
                }

                let retry_secs = ceil_duration_secs(backoff)
                    .max(resp.retry_after_secs.unwrap_or(1))
                    .max(1);
                return Err(self.rate_limit_error(resp.status, &resp.body, retry_secs));
            }

            if ((200..300).contains(&resp.status) || resp.status == 404)
                && !url_str.contains("/batch/gmail/v1")
            {
                self.quota.record_success(&account.id);
            }

            return Ok(resp);
        }
    }

    async fn refresh_token_serialized(
        &self,
        account_id: &str,
        failed_token: Option<&str>,
    ) -> Result<String> {
        let refresh_lock = self.quota.refresh_lock(account_id);
        let _guard = refresh_lock.lock().await;

        let latest = self.load_tokens_or_dead(account_id)?;
        if let Some(old) = failed_token {
            if latest.access_token != old {
                return Ok(latest.access_token);
            }
        } else {
            let still_valid = latest
                .expires_at
                .is_none_or(|exp| exp > Utc::now() + ChronoDuration::seconds(60));
            if still_valid {
                return Ok(latest.access_token);
            }
        }

        let refreshed = self.refresh_access_token(account_id).await?;
        Ok(refreshed.access_token)
    }

    fn load_tokens_or_dead(&self, account_id: &str) -> Result<OAuthTokens> {
        match load_tokens(self.secrets.as_ref(), account_id) {
            Ok(tokens) if tokens.is_legacy_byo() => Err(HearthError::AuthDeadToken {
                provider: self.id().to_string(),
                reason: LEGACY_BYO_RECONNECT_MESSAGE.to_string(),
            }),
            Ok(tokens) => Ok(tokens),
            Err(HearthError::SecretStore(msg))
                if msg.contains("missing Gmail OAuth tokens")
                    || msg.contains("missing stored Google OAuth tokens") =>
            {
                Err(HearthError::AuthDeadToken {
                    provider: self.id().to_string(),
                    reason: "Gmail sign-in credentials are missing; reconnect required".to_string(),
                })
            }
            Err(err) => Err(err),
        }
    }

    async fn valid_access_token(&self, account_id: &str) -> Result<String> {
        let tokens = self.load_tokens_or_dead(account_id)?;
        let now = Utc::now();
        let is_expired = tokens.expires_at.is_some_and(|exp| exp <= now);
        let is_expiring = tokens
            .expires_at
            .is_some_and(|exp| exp <= now + ChronoDuration::seconds(60));
        if is_expiring {
            if tokens.refresh_token.is_some() {
                return self.refresh_token_serialized(account_id, None).await;
            }
            if is_expired {
                return Err(HearthError::AuthDeadToken {
                    provider: self.id().to_string(),
                    reason: "Gmail access token expired with no refresh token; reconnect required"
                        .to_string(),
                });
            }
        }
        Ok(tokens.access_token)
    }

    fn has_refresh_token(&self, account_id: &str) -> Result<bool> {
        Ok(self
            .load_tokens_or_dead(account_id)?
            .refresh_token
            .is_some())
    }

    fn endpoint_url(&self, path: &str) -> Result<Url> {
        let base = self.config.api_base_url.trim_end_matches('/');
        let full = format!("{base}{path}");
        Url::parse(&full)
            .map_err(|e| HearthError::InvalidUrl(format!("invalid Gmail API URL '{full}': {e}")))
    }

    fn rate_limit_error(&self, status: u16, body: &[u8], retry_after_secs: u64) -> HearthError {
        let detail = extract_gmail_error_message(body)
            .unwrap_or_else(|| format!("Gmail API returned HTTP {status} (rate limited)"));
        HearthError::RateLimited {
            provider: self.id().to_string(),
            retry_after_secs: retry_after_secs.max(1),
            message: format!("Gmail API returned HTTP {status}: {detail}"),
        }
    }

    fn api_error(&self, status: u16, body: &[u8], retry_after_secs: Option<u64>) -> HearthError {
        if is_gmail_rate_limit_response(status, body) {
            return self.rate_limit_error(status, body, retry_after_secs.unwrap_or(10));
        }
        let detail = extract_gmail_error_message(body);
        if status == 401 {
            let reason = detail
                .unwrap_or_else(|| "Gmail rejected the access token (HTTP 401)".to_string());
            return HearthError::AuthDeadToken {
                provider: self.id().to_string(),
                reason,
            };
        }
        if status == 403 && is_gmail_auth_permission_error(body) {
            let reason = detail.unwrap_or_else(|| {
                "Gmail permissions were revoked or insufficient (HTTP 403)".to_string()
            });
            return HearthError::AuthDeadToken {
                provider: self.id().to_string(),
                reason,
            };
        }
        if status == 404 {
            return HearthError::NotFound(
                detail.unwrap_or_else(|| "Gmail resource not found".to_string()),
            );
        }
        let msg = detail
            .map(|d| format!("Gmail API returned HTTP {status}: {d}"))
            .unwrap_or_else(|| format!("Gmail API returned HTTP {status}"));
        if status == 408 || (500..600).contains(&status) {
            return HearthError::ServiceUnavailable {
                provider: self.id().to_string(),
                status,
                message: msg,
            };
        }
        HearthError::Provider {
            provider: self.id().to_string(),
            message: msg,
        }
    }

    /// Sends an explicitly user-confirmed message, optionally embedding an idempotency
    /// key (`X-Hearth-Idempotency-Key`) and deterministic `Message-ID` in the RFC 2822 MIME payload.
    pub async fn send_message_with_idempotency(
        &self,
        account: &Account,
        req: &UserInitiatedSend,
        idempotency_key: Option<&str>,
    ) -> Result<SendResult> {
        if !req.is_user_confirmed() {
            return Err(HearthError::ExplicitSendConfirmationRequired);
        }

        let raw_rfc822 = build_raw_send_rfc822(account, req, idempotency_key)?;
        let thread_id = req
            .thread_id
            .as_deref()
            .map(|tid| strip_account_prefix(&account.id, tid))
            .filter(|s| !s.is_empty());

        let (url, content_type, body) =
            if raw_rfc822.len() > GMAIL_MULTIPART_UPLOAD_THRESHOLD_BYTES {
                let (ct, multipart_body) =
                    build_gmail_multipart_upload_body(thread_id, &raw_rfc822)?;
                let url = self
                    .endpoint_url("/upload/gmail/v1/users/me/messages/send?uploadType=multipart")?;
                (url, ct, multipart_body)
            } else {
                let raw = base64url_encode_no_pad(&raw_rfc822);
                let payload = match thread_id {
                    Some(tid) => json!({ "raw": raw, "threadId": tid }),
                    None => json!({ "raw": raw }),
                };
                let body = serde_json::to_vec(&payload)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let url = self.endpoint_url("/gmail/v1/users/me/messages/send")?;
                (url, "application/json".to_string(), body)
            };

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSend,
                Method::POST,
                url.as_str(),
                Some(&content_type),
                Some(body),
                quota_cost::MESSAGES_SEND,
                QuotaPriority::Interactive,
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let sent: GmailSendResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail messages.send response: {e}"))
        })?;

        Ok(SendResult {
            provider_message_id: sent.id,
            provider_thread_id: sent.thread_id,
            sent_at: Utc::now(),
        })
    }

    /// Queries Gmail Sent (`in:sent rfc822msgid:...`) to verify whether an outbound send
    /// associated with `idempotency_key` already landed on the server.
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
        let query = build_sent_check_query(&account.email, key);
        let mut url = self.endpoint_url("/gmail/v1/users/me/messages")?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("q", &query);
            pairs.append_pair("maxResults", "5");
        }

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                quota_cost::MESSAGES_LIST,
                QuotaPriority::Interactive,
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let list: GmailMessageListResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail messages.list response: {e}"))
        })?;

        Ok(list
            .messages
            .and_then(|mut msgs| msgs.drain(..).next())
            .map(|msg| msg.id))
    }
}

#[async_trait]
impl MailProvider for GmailProvider {
    fn id(&self) -> &str {
        "gmail"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Gmail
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
        let (fetched, _) = self
            .fetch_thread_with_format(
                account,
                provider_thread_id,
                GmailFetchFormat::Full,
                QuotaPriority::Interactive,
            )
            .await?;
        Ok(fetched)
    }

    async fn apply_op(&self, account: &Account, op: &Operation) -> Result<()> {
        let thread_id = resolve_provider_thread_id(account, op)?;

        match &op.kind {
            OpKind::Archive | OpKind::Snooze => {
                self.modify_thread_labels(account, &thread_id, &[], &["INBOX".to_string()])
                    .await
            }
            OpKind::Unarchive | OpKind::Unsnooze => {
                self.modify_thread_labels(account, &thread_id, &["INBOX".to_string()], &[])
                    .await
            }
            OpKind::MarkRead => {
                self.modify_thread_labels(account, &thread_id, &[], &["UNREAD".to_string()])
                    .await
            }
            OpKind::MarkUnread => {
                self.modify_thread_labels(account, &thread_id, &["UNREAD".to_string()], &[])
                    .await
            }
            OpKind::Star => {
                self.modify_thread_labels(account, &thread_id, &["STARRED".to_string()], &[])
                    .await
            }
            OpKind::Unstar => {
                self.modify_thread_labels(account, &thread_id, &[], &["STARRED".to_string()])
                    .await
            }
            OpKind::Trash => self.post_thread_action(account, &thread_id, "trash").await,
            OpKind::Untrash => self.post_thread_action(account, &thread_id, "untrash").await,
            OpKind::ApplyLabel => {
                let label_id = extract_label_id(op)?;
                self.modify_thread_labels(account, &thread_id, &[label_id], &[])
                    .await
            }
            OpKind::RemoveLabel => {
                let label_id = extract_label_id(op)?;
                self.modify_thread_labels(account, &thread_id, &[], &[label_id])
                    .await
            }
            OpKind::MoveCategory => {
                let (add_labels, remove_labels) = resolve_category_label_mutation(op)?;
                if add_labels.is_empty() && remove_labels.is_empty() {
                    return Ok(());
                }
                self.modify_thread_labels(account, &thread_id, &add_labels, &remove_labels)
                    .await
            }
            OpKind::SetNeedsReply => Ok(()),
            OpKind::MarkSpam => {
                self.modify_thread_labels(
                    account,
                    &thread_id,
                    &[hearth_core::types::GMAIL_SPAM_LABEL.to_string()],
                    &["INBOX".to_string()],
                )
                .await
            }
            OpKind::UnmarkSpam => {
                self.modify_thread_labels(
                    account,
                    &thread_id,
                    &["INBOX".to_string()],
                    &[hearth_core::types::GMAIL_SPAM_LABEL.to_string()],
                )
                .await
            }
        }
    }

    async fn send_message(
        &self,
        account: &Account,
        req: &UserInitiatedSend,
    ) -> Result<SendResult> {
        self.send_message_with_idempotency(account, req, None).await
    }
}

/// Builds a deterministic RFC 2822 `Message-ID` from the sender's email domain and `idempotency_key`.
pub fn deterministic_message_id(account_email: &str, idempotency_key: &str) -> String {
    let domain = account_email
        .split('@')
        .nth(1)
        .map(str::trim)
        .map(|d| {
            d.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
                .collect::<String>()
        })
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| "hearth.local".to_string());

    let trimmed = idempotency_key.trim();
    let mut sanitized = String::with_capacity(trimmed.len());
    let mut modified = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            sanitized.push(ch);
        } else {
            sanitized.push('-');
            modified = true;
        }
    }
    if sanitized.is_empty() || modified {
        let hash = fnv1a_64(trimmed.as_bytes());
        if sanitized.is_empty() {
            sanitized = format!("{hash:016x}");
        } else {
            sanitized.push_str(&format!("-{hash:08x}"));
        }
    }

    format!("<hearth-{sanitized}@{domain}>")
}

/// Builds the Gmail search query used by `check_sent_by_idempotency_key`.
pub fn build_sent_check_query(account_email: &str, idempotency_key: &str) -> String {
    let msg_id = deterministic_message_id(account_email, idempotency_key);
    let bare = msg_id
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(&msg_id);
    format!("in:sent rfc822msgid:{bare}")
}

/// Builds a Gmail `uploadType=multipart` (`multipart/related`) payload pairing JSON message
/// metadata with raw `message/rfc822` bytes (used when raw RFC 2822 exceeds 4 MB).
pub(crate) fn build_gmail_multipart_upload_body(
    thread_id: Option<&str>,
    raw_rfc822: &[u8],
) -> Result<(String, Vec<u8>)> {
    let boundary = format!("hearth-gmail-upload-{}", Uuid::new_v4().simple());
    let metadata = match thread_id {
        Some(tid) => json!({ "threadId": tid }),
        None => json!({}),
    };
    let meta_bytes = serde_json::to_vec(&metadata)
        .map_err(|e| HearthError::Serialization(e.to_string()))?;

    let mut body = Vec::with_capacity(meta_bytes.len() + raw_rfc822.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: application/json; charset=UTF-8\r\n\r\n");
    body.extend_from_slice(&meta_bytes);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: message/rfc822\r\n\r\n");
    body.extend_from_slice(raw_rfc822);
    if !raw_rfc822.ends_with(b"\r\n") {
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

    let content_type = format!("multipart/related; boundary=\"{boundary}\"");
    Ok((content_type, body))
}

/// Builds a base64url-encoded RFC 2822 payload, embedding `Message-ID` and
/// `X-Hearth-Idempotency-Key` when an `idempotency_key` is supplied.
pub fn build_raw_send_payload_with_idempotency(
    account: &Account,
    req: &UserInitiatedSend,
    idempotency_key: Option<&str>,
) -> Result<String> {
    let raw_bytes = build_raw_send_rfc822(account, req, idempotency_key)?;
    Ok(base64url_encode_no_pad(&raw_bytes))
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn strip_account_prefix<'a>(account_id: &str, id: &'a str) -> &'a str {
    let prefix = format!("{account_id}:");
    id.strip_prefix(&prefix).unwrap_or(id)
}

fn validate_gmail_id(id: &str) -> Result<&str> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(HearthError::Config(format!(
            "invalid Gmail identifier '{id}'"
        )));
    }
    Ok(trimmed)
}

fn resolve_provider_thread_id(account: &Account, op: &Operation) -> Result<String> {
    let raw = if let Some(tid) = op
        .payload_json
        .as_ref()
        .and_then(|v| v.get("provider_thread_id"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        tid
    } else {
        strip_account_prefix(&account.id, &op.thread_id)
    };
    Ok(validate_gmail_id(raw)?.to_string())
}

fn extract_label_id(op: &Operation) -> Result<String> {
    let payload = op.payload_json.as_ref().ok_or_else(|| {
        HearthError::Config(format!(
            "operation '{}' ({:?}) requires payload_json with a label id",
            op.id, op.kind
        ))
    })?;

    if let Some(s) = payload.as_str().filter(|s| !s.trim().is_empty()) {
        return Ok(s.to_string());
    }

    for key in ["provider_label_id", "label_id", "label"] {
        if let Some(s) = payload
            .get(key)
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return Ok(s.to_string());
        }
    }

    Err(HearthError::Config(format!(
        "operation '{}' ({:?}) missing provider_label_id or label_id in payload_json",
        op.id, op.kind
    )))
}

fn resolve_category_label_mutation(op: &Operation) -> Result<(Vec<String>, Vec<String>)> {
    let Some(payload) = op.payload_json.as_ref() else {
        return Ok((Vec::new(), Vec::new()));
    };

    // AC 9: Moving a thread between Hearth tabs or Updates sub-labels is strictly local and must
    // NEVER write `CATEGORY_*` (or any other category) label mutations back to Gmail. Only moves
    // to Spam propagate to Gmail (`SPAM` added, `INBOX` removed).
    if let Some(cat) = payload.as_str().or_else(|| {
        payload
            .get("category_id")
            .or_else(|| payload.get("category"))
            .or_else(|| payload.get("slug"))
            .and_then(|v| v.as_str())
    }) {
        if let Some(gmail_label) = map_hearth_category_to_gmail_label(cat) {
            return Ok((vec![gmail_label.to_string()], vec!["INBOX".to_string()]));
        }
    }

    Ok((Vec::new(), Vec::new()))
}

fn map_hearth_category_to_gmail_label(category: &str) -> Option<&'static str> {
    if hearth_core::is_spam_category_ref(category) {
        Some(hearth_core::types::GMAIL_SPAM_LABEL)
    } else {
        None
    }
}

fn update_latest_history_id(current: &mut Option<String>, candidate: Option<&str>) {
    let Some(cand) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let should_replace = match current.as_deref() {
        None => true,
        Some(cur) => match (cand.parse::<u64>(), cur.parse::<u64>()) {
            (Ok(c_num), Ok(cur_num)) => c_num > cur_num,
            _ => cand > cur,
        },
    };
    if should_replace {
        *current = Some(cand.to_string());
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailThreadListResponse {
    threads: Option<Vec<GmailThreadSummary>>,
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailThreadSummary {
    id: String,
    history_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailHistoryListResponse {
    history: Option<Vec<GmailHistoryRecord>>,
    history_id: Option<String>,
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailHistoryRecord {
    id: Option<String>,
    messages: Option<Vec<GmailHistoryMessageRef>>,
    messages_added: Option<Vec<GmailHistoryMessageItem>>,
    messages_deleted: Option<Vec<GmailHistoryMessageItem>>,
    labels_added: Option<Vec<GmailHistoryLabelChange>>,
    labels_removed: Option<Vec<GmailHistoryLabelChange>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailHistoryMessageItem {
    message: GmailHistoryMessageRef,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailHistoryLabelChange {
    message: GmailHistoryMessageRef,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailHistoryMessageRef {
    #[allow(dead_code)]
    id: Option<String>,
    thread_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailProfileResponse {
    history_id: Option<String>,
    email_address: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailSendResponse {
    id: String,
    thread_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailMessageListResponse {
    messages: Option<Vec<GmailMessageListItem>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailMessageListItem {
    id: String,
}

#[derive(Debug, Deserialize)]
struct GmailApiErrorEnvelope {
    error: GmailApiErrorDetail,
}

#[derive(Debug, Deserialize)]
struct GmailApiErrorDetail {
    message: Option<String>,
    errors: Option<Vec<GmailApiErrorReason>>,
}

#[derive(Debug, Deserialize)]
struct GmailApiErrorReason {
    reason: Option<String>,
}

fn extract_gmail_error_message(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<GmailApiErrorEnvelope>(body)
        .ok()
        .and_then(|e| e.error.message)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn is_gmail_auth_permission_error(body: &[u8]) -> bool {
    if let Ok(env) = serde_json::from_slice::<GmailApiErrorEnvelope>(body) {
        if let Some(reasons) = env.error.errors {
            for item in reasons {
                if let Some(reason) = item.reason {
                    let lower = reason.to_ascii_lowercase();
                    if matches!(
                        lower.as_str(),
                        "insufficientpermissions" | "autherror" | "invalidcredentials"
                    ) {
                        return true;
                    }
                }
            }
        }
        if let Some(msg) = env.error.message {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("insufficient authentication scopes")
                || lower.contains("invalid credentials")
            {
                return true;
            }
        }
    }
    false
}

fn ceil_duration_secs(d: Duration) -> u64 {
    let secs = d.as_secs();
    if d.subsec_nanos() > 0 {
        secs.saturating_add(1)
    } else {
        secs
    }
}

/// Extracts a sanitized, short ASCII machine-readable Gmail error reason code (e.g.
/// `userRateLimitExceeded`, `rateLimitExceeded`, `tooManyConcurrentRequests`) for safe
/// logging in What Left My Mac without exposing raw message text or user data.
pub(crate) fn extract_gmail_error_reason(body: &[u8]) -> Option<String> {
    if let Ok(env) = serde_json::from_slice::<GmailApiErrorEnvelope>(body) {
        if let Some(reasons) = env.error.errors {
            for item in reasons {
                if let Some(reason) = item.reason {
                    let trimmed = reason.trim();
                    if !trimmed.is_empty()
                        && trimmed.len() <= 64
                        && trimmed
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
        if let Some(msg) = env.error.message {
            if msg.to_ascii_lowercase().contains("too many concurrent requests") {
                return Some("tooManyConcurrentRequests".to_string());
            }
        }
    }
    None
}

/// Returns true when Gmail rejected the request due to a transient per-user or per-minute
/// rate/quota limit (HTTP 429, or HTTP 403 with `rateLimitExceeded`, `userRateLimitExceeded`,
/// `quotaExceeded`, `dailyLimitExceeded`, or `"Quota exceeded"`). Non-quota 403 errors
/// (insufficient scopes, forbidden) return false.
pub(crate) fn is_gmail_rate_limit_response(status: u16, body: &[u8]) -> bool {
    if status == 429 {
        return true;
    }
    if status != 403 {
        return false;
    }
    if let Ok(env) = serde_json::from_slice::<GmailApiErrorEnvelope>(body) {
        if let Some(reasons) = env.error.errors {
            for item in reasons {
                if let Some(reason) = item.reason {
                    let lower = reason.to_ascii_lowercase();
                    if matches!(
                        lower.as_str(),
                        "ratelimitexceeded"
                            | "userratelimitexceeded"
                            | "quotaexceeded"
                            | "dailylimitexceeded"
                    ) {
                        return true;
                    }
                }
            }
        }
        if let Some(msg) = env.error.message {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("quota exceeded")
                || lower.contains("rate limit")
                || lower.contains("units per minute per user")
                || lower.contains("too many concurrent requests")
            {
                return true;
            }
        }
    }
    let raw = String::from_utf8_lossy(body).to_ascii_lowercase();
    raw.contains("quota exceeded")
        || raw.contains("userratelimitexceeded")
        || raw.contains("ratelimitexceeded")
        || raw.contains("too many concurrent requests")
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::{EmailAddress, InMemorySecretStore};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_account() -> Account {
        let now = Utc::now();
        Account {
            id: "acc-1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    fn test_send() -> UserInitiatedSend {
        UserInitiatedSend::from_explicit_user_action(
            "acc-1".to_string(),
            vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            vec![],
            vec![],
            "Send safety test".to_string(),
            "Hello Sam".to_string(),
            None,
            None,
            None,
            true,
        )
        .unwrap()
    }

    #[test]
    fn raw_send_payload_embeds_idempotency_header_and_deterministic_message_id() {
        let account = test_account();
        let req = test_send();

        let raw1 = build_raw_send_payload_with_idempotency(&account, &req, Some("key-abc-123"))
            .unwrap();
        let raw2 = build_raw_send_payload_with_idempotency(&account, &req, Some("key-abc-123"))
            .unwrap();

        let decoded1 = String::from_utf8(base64_decode_lenient(&raw1).unwrap()).unwrap();
        let decoded2 = String::from_utf8(base64_decode_lenient(&raw2).unwrap()).unwrap();

        assert!(decoded1.contains("X-Hearth-Idempotency-Key: key-abc-123\r\n"));
        assert!(decoded1.contains("Message-ID: <hearth-key-abc-123@example.com>\r\n"));
        assert!(decoded2.contains("Message-ID: <hearth-key-abc-123@example.com>\r\n"));
        assert!(decoded1.contains("Subject: Send safety test\r\n"));
        assert!(decoded1.contains("\r\n\r\nHello Sam\r\n"));

        let raw_none = build_raw_send_payload_with_idempotency(&account, &req, None).unwrap();
        let decoded_none = String::from_utf8(base64_decode_lenient(&raw_none).unwrap()).unwrap();
        assert!(!decoded_none.contains("X-Hearth-Idempotency-Key"));
    }

    #[test]
    fn build_sent_check_query_matches_deterministic_message_id() {
        let msg_id = deterministic_message_id("alex@example.com", "550e8400-e29b-41d4");
        assert_eq!(msg_id, "<hearth-550e8400-e29b-41d4@example.com>");
        let query = build_sent_check_query("alex@example.com", "550e8400-e29b-41d4");
        assert_eq!(
            query,
            "in:sent rfc822msgid:hearth-550e8400-e29b-41d4@example.com"
        );
    }

    #[tokio::test]
    async fn check_sent_by_idempotency_key_queries_gmail_sent_and_handles_empty() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let mut captured_targets = Vec::new();
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let target = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("")
                    .to_string();
                captured_targets.push(target);

                let body = if idx == 0 {
                    r#"{"messages":[{"id":"gmail-sent-99","threadId":"thr-99"}]}"#
                } else {
                    r#"{"resultSizeEstimate":0}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).await.unwrap();
            }
            captured_targets
        });

        let secrets = Arc::new(InMemorySecretStore::new());
        let tokens = OAuthTokens {
            access_token: "test-token".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: None,
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        crate::oauth::save_tokens(secrets.as_ref(), "acc-1", &tokens).unwrap();

        let provider = GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}"),
                ..Default::default()
            },
            secrets,
            Arc::new(NoopNetworkLogSink),
        );
        let account = test_account();

        let found = provider
            .check_sent_by_idempotency_key(&account, "idem-key-1")
            .await
            .unwrap();
        assert_eq!(found.as_deref(), Some("gmail-sent-99"));

        let missing = provider
            .check_sent_by_idempotency_key(&account, "idem-key-2")
            .await
            .unwrap();
        assert_eq!(missing, None);

        let targets = server.await.unwrap();
        assert!(targets[0].contains("/gmail/v1/users/me/messages?"));
        assert!(targets[0].contains("in%3Asent+rfc822msgid%3Ahearth-idem-key-1%40example.com"));
    }

    #[test]
    fn gmail_rate_limit_detection_matches_429_and_403_quota_but_not_permission_403() {
        assert!(is_gmail_rate_limit_response(429, b"{}"));
        let quota_body = br#"{"error":{"code":403,"message":"Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user' of service 'gmail.googleapis.com'","errors":[{"reason":"rateLimitExceeded"}]}}"#;
        assert!(is_gmail_rate_limit_response(403, quota_body));
        let perm_body = br#"{"error":{"code":403,"message":"Request had insufficient authentication scopes.","errors":[{"reason":"insufficientPermissions"}]}}"#;
        assert!(!is_gmail_rate_limit_response(403, perm_body));
        assert!(!is_gmail_rate_limit_response(404, quota_body));
    }

    #[tokio::test]
    async fn authed_request_retries_gmail_403_quota_and_succeeds() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await.unwrap();
                let resp = if idx == 0 {
                    let body = r#"{"error":{"code":403,"message":"Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user'","errors":[{"reason":"userRateLimitExceeded"}]}}"#;
                    format!(
                        "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                } else {
                    let body = r#"{"emailAddress":"alex@example.com","historyId":"9001"}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                };
                stream.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let secrets = Arc::new(InMemorySecretStore::new());
        let tokens = OAuthTokens {
            access_token: "test-token".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: None,
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        crate::oauth::save_tokens(secrets.as_ref(), "acc-1", &tokens).unwrap();

        let provider = GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}"),
                rate_limit_max_retries: 3,
                rate_limit_base_backoff: Duration::from_millis(5),
                initial_sync_request_delay: Duration::ZERO,
                ..Default::default()
            },
            secrets,
            Arc::new(NoopNetworkLogSink),
        );
        let account = test_account();
        let email = provider.fetch_account_email(&account).await.unwrap();
        assert_eq!(email.as_deref(), Some("alex@example.com"));
        server.await.unwrap();
    }

    #[test]
    fn move_category_never_maps_non_spam_categories_to_gmail_labels() {
        let non_spam = [
            "primary",
            "cat-primary",
            "personal",
            "social",
            "cat-social",
            "promotions",
            "cat-promotions",
            "updates",
            "cat-updates",
            "forums",
            "cat-forums",
            "receipts",
            "cat-receipts",
            "shipping",
            "cat-shipping",
            "security",
            "cat-security",
            "notifications",
            "cat-notifications",
            "needs-reply",
            "cat-needs-reply",
            "important",
            "cat-important",
            "newsletters",
            "cat-newsletters",
        ];
        let now = Utc::now();
        for cat in non_spam {
            assert_eq!(
                map_hearth_category_to_gmail_label(cat),
                None,
                "category '{cat}' must not map to any Gmail label"
            );
            let op = Operation {
                id: format!("op-{cat}"),
                account_id: "acc-1".to_string(),
                thread_id: "thr-1".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": cat })),
                status: hearth_core::OpStatus::Pending,
                attempts: 0,
                max_attempts: 5,
                last_error: None,
                undo_of_op_id: None,
                available_at: now,
                created_at: now,
                updated_at: now,
            };
            let (add, remove) = resolve_category_label_mutation(&op).unwrap();
            assert!(add.is_empty(), "category '{cat}' must not add Gmail labels");
            assert!(
                remove.is_empty(),
                "category '{cat}' must not remove Gmail labels"
            );
        }

        // Even explicit CATEGORY_* fields inside a MoveCategory payload must be ignored.
        let explicit_cat_op = Operation {
            id: "op-explicit-cat".to_string(),
            account_id: "acc-1".to_string(),
            thread_id: "thr-1".to_string(),
            message_id: None,
            kind: OpKind::MoveCategory,
            payload_json: Some(json!({
                "category_id": "updates",
                "add_label_ids": ["CATEGORY_UPDATES"],
                "remove_label_ids": ["CATEGORY_PERSONAL"],
                "provider_label_id": "CATEGORY_UPDATES"
            })),
            status: hearth_core::OpStatus::Pending,
            attempts: 0,
            max_attempts: 5,
            last_error: None,
            undo_of_op_id: None,
            available_at: now,
            created_at: now,
            updated_at: now,
        };
        let (add, remove) = resolve_category_label_mutation(&explicit_cat_op).unwrap();
        assert!(add.is_empty());
        assert!(remove.is_empty());

        // Spam moves still map to SPAM + remove INBOX.
        for spam_ref in ["spam", "cat-spam", "SPAM"] {
            assert_eq!(map_hearth_category_to_gmail_label(spam_ref), Some("SPAM"));
            let op = Operation {
                id: format!("op-{spam_ref}"),
                account_id: "acc-1".to_string(),
                thread_id: "thr-1".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(json!({ "category_id": spam_ref })),
                status: hearth_core::OpStatus::Pending,
                attempts: 0,
                max_attempts: 5,
                last_error: None,
                undo_of_op_id: None,
                available_at: now,
                created_at: now,
                updated_at: now,
            };
            let (add, remove) = resolve_category_label_mutation(&op).unwrap();
            assert_eq!(add, vec!["SPAM".to_string()]);
            assert_eq!(remove, vec!["INBOX".to_string()]);
        }
    }

    #[test]
    fn gmail_config_debug_redacts_secrets_and_masks_client_ids() {
        let cfg = GmailConfig {
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "222222222222-hearthsecretclient.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret-value".to_string()),
            }),
            ..GmailConfig::default()
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("hearthsecretclient"));
        assert!(!dbg.contains("SYNTHETIC-hearth-secret-value"));
        assert!(dbg.contains("[REDACTED]"));
        assert!(dbg.contains("2222…apps.googleusercontent.com"));
    }
}
