//! Phase 1A Gmail provider: OAuth loopback + PKCE (S256), `history.list` sync,
//! MIME thread fetching, queued mutation ops, and explicit user-only send.

pub mod attachments;
pub mod client_config;
pub mod crypto;
pub mod mime;
pub mod network;
pub mod oauth;
pub mod people;

use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::stream::{self, StreamExt};
use chrono::{Duration as ChronoDuration, Utc};
use hearth_core::{
    Account, Database, FetchedThread, HearthError, KeychainSecretStore, MailProvider,
    MailProviderKind, NetworkLogPurpose, OpKind, Operation, Result, SecretStore, SendResult,
    SyncResult, UserInitiatedSend,
};
use reqwest::Method;
use serde::Deserialize;
use serde_json::json;
use url::Url;

use crate::mime::{build_raw_send_payload, gmail_thread_to_fetched, GmailThreadResource};
use crate::network::{
    execute_logged_request, DatabaseNetworkLogSink, HttpResponse, LoggedRequest, NetworkLogSink,
    NoopNetworkLogSink,
};
use crate::oauth::{
    load_tokens, DEFAULT_GOOGLE_OAUTH_AUTH_URL, DEFAULT_GOOGLE_OAUTH_REVOKE_URL,
    DEFAULT_GOOGLE_OAUTH_TOKEN_URL,
};

pub use crate::client_config::{
    client_from_parts, delete_oauth_client, embedded_hearth_oauth_client, env_oauth_client,
    load_oauth_client, mask_client_id, oauth_client_status, oauth_client_status_with_hearth,
    parse_client_secret_json, parse_embedded_oauth_client, resolve_oauth_client, save_oauth_client,
    validate_client_id, GmailOAuthClient, GmailOAuthClientKind, GmailOAuthClientSource,
    GmailOAuthClientStatus, GMAIL_OAUTH_CLIENT_SECRET_KEY, HEARTH_GOOGLE_CLIENT_ID_ENV,
    HEARTH_GOOGLE_CLIENT_SECRET_ENV,
};
pub use crate::crypto::{
    base64_decode_lenient, base64url_encode_no_pad, compute_pkce_challenge_s256,
    generate_oauth_state, generate_pkce_s256, sha256, PkceChallenge,
};
pub use crate::network::{InMemoryNetworkLogSink, NetworkLogSink as GmailNetworkLogSink};
pub use crate::oauth::{
    build_authorize_url, build_incremental_authorize_url, people_token_secret_key,
    token_has_any_people_scope, token_has_gmail_modify_scope, token_has_scope,
    token_people_scope_status, token_secret_key, GooglePeopleScopeStatus, OAuthCallback,
    OAuthFlowSession, OAuthTokens, DEFAULT_GMAIL_SCOPES,
    DEFAULT_GOOGLE_OAUTH_REVOKE_URL as GOOGLE_OAUTH_REVOKE_URL, GMAIL_MODIFY_SCOPE,
    GOOGLE_PEOPLE_CONTACTS_SCOPE, GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE, GOOGLE_PEOPLE_SCOPES,
    HEARTH_GMAIL_SCOPES,
};
pub use crate::people::{DEFAULT_GOOGLE_PEOPLE_API_BASE_URL, DIFFERENT_ACCOUNT_ERROR_MESSAGE};

pub const DEFAULT_GMAIL_API_BASE_URL: &str = "https://gmail.googleapis.com";

/// Configuration for `GmailProvider` endpoints and OAuth client settings.
#[derive(Clone)]
pub struct GmailConfig {
    pub api_base_url: String,
    pub people_api_base_url: String,
    pub oauth_auth_url: String,
    pub oauth_token_url: String,
    pub oauth_revoke_url: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    /// Embedded official Hearth OAuth client (defaults to compile-time `HEARTH_GOOGLE_CLIENT_ID`).
    pub hearth_oauth_client: Option<GmailOAuthClient>,
    pub scopes: Vec<String>,
    pub initial_sync_max_threads: usize,
    pub request_timeout: Duration,
    /// Maximum automatic retries on Gmail HTTP 429 or HTTP 403 quota/rate-limit errors.
    pub rate_limit_max_retries: usize,
    /// Base backoff delay for rate-limit retries (doubles each retry, capped at 30s).
    pub rate_limit_base_backoff: Duration,
    /// Gentle pacing delay between thread fetches during initial sync to stay below
    /// Gmail's 250 quota-units/sec/user burst ceiling.
    pub initial_sync_request_delay: Duration,
    /// Thread fetches kept in flight at once during initial sync (paced by
    /// `initial_sync_request_delay`, so the quota ceiling still holds).
    pub initial_sync_concurrency: usize,
    /// Threads handed to the caller per batch during initial sync, so the inbox fills
    /// progressively instead of waiting for the whole first sync.
    pub initial_sync_batch_size: usize,
    /// Maximum recent Gmail `SPAM`-labeled threads fetched per sync to populate the
    /// dedicated Spam carve-out folder (capped & best-effort so inbox sync never slows).
    pub spam_sync_max_threads: usize,
}

impl fmt::Debug for GmailConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let masked_id = if self.client_id.trim().is_empty() {
            String::new()
        } else {
            mask_client_id(&self.client_id)
        };
        f.debug_struct("GmailConfig")
            .field("api_base_url", &self.api_base_url)
            .field("people_api_base_url", &self.people_api_base_url)
            .field("oauth_auth_url", &self.oauth_auth_url)
            .field("oauth_token_url", &self.oauth_token_url)
            .field("oauth_revoke_url", &self.oauth_revoke_url)
            .field("client_id", &masked_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .field("hearth_oauth_client", &self.hearth_oauth_client)
            .field("scopes", &self.scopes)
            .field("initial_sync_max_threads", &self.initial_sync_max_threads)
            .field("request_timeout", &self.request_timeout)
            .field("rate_limit_max_retries", &self.rate_limit_max_retries)
            .field("rate_limit_base_backoff", &self.rate_limit_base_backoff)
            .field(
                "initial_sync_request_delay",
                &self.initial_sync_request_delay,
            )
            .field("initial_sync_concurrency", &self.initial_sync_concurrency)
            .field("initial_sync_batch_size", &self.initial_sync_batch_size)
            .field("spam_sync_max_threads", &self.spam_sync_max_threads)
            .finish()
    }
}

impl Default for GmailConfig {
    fn default() -> Self {
        Self {
            api_base_url: DEFAULT_GMAIL_API_BASE_URL.to_string(),
            people_api_base_url: DEFAULT_GOOGLE_PEOPLE_API_BASE_URL.to_string(),
            oauth_auth_url: DEFAULT_GOOGLE_OAUTH_AUTH_URL.to_string(),
            oauth_token_url: DEFAULT_GOOGLE_OAUTH_TOKEN_URL.to_string(),
            oauth_revoke_url: DEFAULT_GOOGLE_OAUTH_REVOKE_URL.to_string(),
            client_id: String::new(),
            client_secret: None,
            hearth_oauth_client: embedded_hearth_oauth_client(),
            scopes: DEFAULT_GMAIL_SCOPES.iter().map(|s| (*s).to_string()).collect(),
            initial_sync_max_threads: 100,
            request_timeout: Duration::from_secs(30),
            rate_limit_max_retries: 4,
            rate_limit_base_backoff: Duration::from_secs(1),
            initial_sync_request_delay: Duration::from_millis(45),
            initial_sync_concurrency: 4,
            initial_sync_batch_size: 10,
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

/// Direct Gmail API provider implementing `hearth_core::MailProvider`.
#[derive(Clone)]
pub struct GmailProvider {
    config: GmailConfig,
    http: std::result::Result<reqwest::Client, String>,
    secrets: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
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
        let http = reqwest::Client::builder()
            .timeout(config.request_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| {
                format!("Failed to configure Gmail HTTP client: {}", error.without_url())
            });
        Self {
            config,
            http,
            secrets,
            network_log,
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

    fn http_client(&self) -> Result<&reqwest::Client> {
        self.http.as_ref().map_err(|message| HearthError::Provider {
            provider: self.id().to_string(),
            message: message.clone(),
        })
    }

    pub fn config(&self) -> &GmailConfig {
        &self.config
    }

    /// Starts a loopback `127.0.0.1:0` listener and returns the PKCE S256 authorization session
    /// for the bring-your-own Gmail OAuth client.
    pub async fn start_oauth_flow(&self) -> Result<OAuthFlowSession> {
        self.start_oauth_flow_for_kind(GmailOAuthClientKind::BringYourOwn)
            .await
    }

    /// Starts a loopback `127.0.0.1:0` listener and returns the PKCE S256 authorization session
    /// for the specified OAuth client kind.
    ///
    /// - `GmailOAuthClientKind::Hearth` uses the embedded Hearth OAuth client and requests
    ///   `HEARTH_GMAIL_SCOPES` (`gmail.modify`, `contacts.readonly`, `contacts.other.readonly`).
    /// - `GmailOAuthClientKind::BringYourOwn` uses the Keychain/env client and `self.config.scopes`.
    pub async fn start_oauth_flow_for_kind(
        &self,
        kind: GmailOAuthClientKind,
    ) -> Result<OAuthFlowSession> {
        let client = self.require_oauth_client_for_kind(kind)?;
        let hearth_scopes: Vec<String>;
        let scopes: &[String] = match kind {
            GmailOAuthClientKind::Hearth => {
                hearth_scopes = HEARTH_GMAIL_SCOPES.iter().map(|s| (*s).to_string()).collect();
                &hearth_scopes
            }
            GmailOAuthClientKind::BringYourOwn => &self.config.scopes,
        };
        oauth::start_oauth_flow(&self.config.oauth_auth_url, &client.client_id, scopes).await
    }

    /// The effective bring-your-own OAuth client: Keychain-imported client first, then the client
    /// from `GmailConfig` (the legacy `HEARTH_GMAIL_CLIENT_ID` env var fallback).
    pub fn effective_oauth_client(&self) -> (Option<GmailOAuthClient>, GmailOAuthClientSource) {
        let fallback = self.config_fallback_client();
        resolve_oauth_client(self.secrets.as_ref(), fallback.as_ref())
    }

    /// The configured embedded official Hearth OAuth client, if available.
    pub fn hearth_oauth_client(&self) -> Option<&GmailOAuthClient> {
        self.config
            .hearth_oauth_client
            .as_ref()
            .filter(|c| !c.client_id.trim().is_empty())
    }

    /// Non-secret status of the effective OAuth client and embedded Hearth availability for the UI.
    pub fn oauth_client_status(&self) -> GmailOAuthClientStatus {
        let fallback = self.config_fallback_client();
        oauth_client_status_with_hearth(
            self.secrets.as_ref(),
            fallback.as_ref(),
            self.hearth_oauth_client(),
        )
    }

    /// Returns `true` when an OAuth client for `kind` (`Hearth` or `BringYourOwn`) is configured.
    pub fn has_oauth_client_for_kind(&self, kind: GmailOAuthClientKind) -> bool {
        self.require_oauth_client_for_kind(kind).is_ok()
    }

    fn config_fallback_client(&self) -> Option<GmailOAuthClient> {
        let id = self.config.client_id.trim();
        (!id.is_empty()).then(|| GmailOAuthClient {
            client_id: id.to_string(),
            client_secret: self.config.client_secret.clone(),
            project_id: None,
        })
    }

    fn require_oauth_client(&self) -> Result<GmailOAuthClient> {
        self.effective_oauth_client().0.ok_or_else(|| {
            HearthError::Config(
                "No Gmail OAuth client is set up. Import your client_secret JSON (or paste the Client ID) in Settings → Accounts & Connections."
                    .to_string(),
            )
        })
    }

    fn require_oauth_client_for_kind(
        &self,
        kind: GmailOAuthClientKind,
    ) -> Result<GmailOAuthClient> {
        match kind {
            GmailOAuthClientKind::Hearth => self.hearth_oauth_client().cloned().ok_or_else(|| {
                HearthError::Config(
                    "Official Hearth Sign in with Google is not available in this build. Use an official Hearth Mail release or connect with your own Google OAuth client in Settings → Accounts & Connections."
                        .to_string(),
                )
            }),
            GmailOAuthClientKind::BringYourOwn => self.require_oauth_client(),
        }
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
            )
            .await?;
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
        }
        let profile: GmailProfileResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail profile response: {e}"))
        })?;
        Ok(profile.email_address.filter(|e| !e.trim().is_empty()))
    }

    /// Exchanges an authorization code + PKCE `code_verifier` for tokens stored in `SecretStore`
    /// using the bring-your-own Gmail OAuth client.
    pub async fn exchange_code(
        &self,
        account_id: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OAuthTokens> {
        self.exchange_code_for_kind(
            account_id,
            code,
            code_verifier,
            redirect_uri,
            GmailOAuthClientKind::BringYourOwn,
        )
        .await
    }

    /// Exchanges an authorization code + PKCE `code_verifier` for tokens stored in `SecretStore`
    /// using the specified OAuth client kind and tagging the persisted tokens with `kind`.
    ///
    /// Fails without storing anything if Google's token response explicitly includes `scope` and
    /// omits `gmail.modify`.
    pub async fn exchange_code_for_kind(
        &self,
        account_id: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        kind: GmailOAuthClientKind,
    ) -> Result<OAuthTokens> {
        let client = self.require_oauth_client_for_kind(kind)?;
        let tokens = oauth::exchange_code_without_saving(
            self.http_client()?,
            self.network_log.as_ref(),
            self.id(),
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            code,
            code_verifier,
            redirect_uri,
            kind,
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

    /// Refreshes the stored access token for `account_id` using the same OAuth client kind that
    /// originally issued the account's tokens, and updates `SecretStore`.
    pub async fn refresh_access_token(&self, account_id: &str) -> Result<OAuthTokens> {
        let existing = load_tokens(self.secrets.as_ref(), account_id)?;
        let client = self.require_oauth_client_for_kind(existing.client_kind)?;
        oauth::refresh_access_token(
            self.http_client()?,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            self.id(),
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            account_id,
        )
        .await
    }

    /// Revokes the stored Google OAuth token for `account_id` at Google's revocation endpoint.
    ///
    /// Returns `Ok(true)` if a stored token was revoked, `Ok(false)` if no OAuth token was stored
    /// for `account_id`, or `Err` if the revocation request failed.
    pub async fn revoke_tokens(&self, account_id: &str) -> Result<bool> {
        oauth::revoke_token(
            self.http_client()?,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            self.id(),
            &self.config.oauth_revoke_url,
            account_id,
        )
        .await
    }

    /// Starts an incremental-consent loopback PKCE S256 OAuth flow for Google contacts
    /// (`contacts.readonly` + `contacts.other.readonly`) using the specified OAuth client `kind`
    /// (`Hearth` or `BringYourOwn`). Never alters existing Gmail mail tokens.
    pub async fn start_people_incremental_oauth_for_kind(
        &self,
        kind: GmailOAuthClientKind,
        login_hint: Option<&str>,
    ) -> Result<OAuthFlowSession> {
        let client = self.require_oauth_client_for_kind(kind)?;
        let scopes: Vec<String> = GOOGLE_PEOPLE_SCOPES
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        oauth::start_incremental_oauth_flow(
            &self.config.oauth_auth_url,
            &client.client_id,
            &scopes,
            login_hint,
        )
        .await
    }

    /// Starts an incremental-consent loopback PKCE S256 OAuth flow for Google contacts using the
    /// bring-your-own Google OAuth client.
    pub async fn start_people_incremental_oauth(
        &self,
        login_hint: Option<&str>,
    ) -> Result<OAuthFlowSession> {
        self.start_people_incremental_oauth_for_kind(
            GmailOAuthClientKind::BringYourOwn,
            login_hint,
        )
        .await
    }

    /// Exchanges an incremental-consent authorization code for Google contacts tokens using `kind`,
    /// verifies that at least one contacts scope was granted and that the granted token matches
    /// `expected_email` (case-insensitive), handles missing `refresh_token` without wiping valid
    /// state, and stores the isolated tokens under `people_token_secret_key(account_id)` tagged
    /// with `kind` without touching Gmail mail tokens.
    #[allow(clippy::too_many_arguments)]
    pub async fn exchange_people_code_for_kind(
        &self,
        account_id: &str,
        expected_email: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        kind: GmailOAuthClientKind,
    ) -> Result<OAuthTokens> {
        let client = self.require_oauth_client_for_kind(kind)?;
        let mut tokens = oauth::exchange_code_without_saving(
            self.http_client()?,
            self.network_log.as_ref(),
            "google_people",
            &self.config.oauth_token_url,
            &client.client_id,
            client.client_secret.as_deref(),
            code,
            code_verifier,
            redirect_uri,
            kind,
        )
        .await?;

        if !token_has_any_people_scope(&tokens) {
            return Err(HearthError::Provider {
                provider: "google_people".to_string(),
                message: "Google contacts permission was not granted".to_string(),
            });
        }

        people::verify_incremental_token_email(
            self.http_client()?,
            self.network_log.as_ref(),
            &self.config.api_base_url,
            &self.config.people_api_base_url,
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
                .filter(|existing| existing.client_kind == kind)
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

    /// Exchanges an incremental-consent authorization code for bring-your-own Google contacts tokens.
    pub async fn exchange_people_code(
        &self,
        account_id: &str,
        expected_email: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OAuthTokens> {
        self.exchange_people_code_for_kind(
            account_id,
            expected_email,
            code,
            code_verifier,
            redirect_uri,
            GmailOAuthClientKind::BringYourOwn,
        )
        .await
    }

    /// Returns which Google contacts scopes are currently granted for `account_id` across both
    /// built-in Hearth and bring-your-own OAuth clients.
    ///
    /// Legacy tokens with missing or empty `scope` report `{ saved_contacts: false, other_contacts: false }`.
    pub fn people_scope_status(&self, account_id: &str) -> GooglePeopleScopeStatus {
        people::people_scope_status_for_account(self.secrets.as_ref(), account_id)
    }

    /// Returns `true` when `account_id` currently has at least one granted Google contacts scope
    /// (for either built-in Hearth or bring-your-own OAuth clients).
    pub fn has_people_authorization(&self, account_id: &str) -> bool {
        self.people_scope_status(account_id).any_granted()
    }

    /// Deletes only the isolated Google People token bundle for `account_id`, leaving Gmail mail
    /// tokens completely untouched.
    pub fn delete_people_tokens(&self, account_id: &str) -> Result<()> {
        self.secrets
            .delete_secret(&people_token_secret_key(account_id))
    }

    /// Fetches saved contacts (`people.connections.list`) and/or other contacts (`otherContacts.list`)
    /// for a Google account (built-in Hearth or bring-your-own), returning names and emails only.
    pub async fn fetch_google_people_contacts(
        &self,
        account: &Account,
    ) -> Result<Vec<hearth_core::contact_index::OptionalContactCard>> {
        people::fetch_people_contacts(
            self.http_client()?,
            self.network_log.as_ref(),
            self.secrets.as_ref(),
            &self.config.people_api_base_url,
            &self.config.oauth_token_url,
            |kind| self.require_oauth_client_for_kind(kind),
            &account.id,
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
        let mut details = match account.sync_cursor.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(history_id) => self.sync_incremental(account, history_id, on_batch).await?,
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
            let page_size = remaining.min(100);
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
                )
                .await?;

            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body));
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

        // Fetch a few threads at once, each start paced `initial_sync_request_delay` apart so the
        // burst stays under Gmail's per-user quota, and hand them over in small batches (newest
        // first) so the inbox fills within a second instead of after the whole first sync.
        let concurrency = self.config.initial_sync_concurrency.max(1);
        let batch_size = self.config.initial_sync_batch_size.max(1);
        let delay = self.config.initial_sync_request_delay;
        let started = tokio::time::Instant::now();
        // Owned ids (not `&String`) keep the stream's future `Send` for `async_trait` callers.
        let planned: Vec<(tokio::time::Instant, String)> = thread_ids
            .into_iter()
            .enumerate()
            .map(|(idx, tid)| {
                let offset = delay.saturating_mul(u32::try_from(idx).unwrap_or(u32::MAX));
                (started + offset, tid)
            })
            .collect();
        let mut fetches = stream::iter(planned)
            .map(|(start_at, tid)| async move {
                tokio::time::sleep_until(start_at).await;
                self.fetch_thread_with_history(account, &tid).await
            })
            .buffered(concurrency);

        let mut batch: Vec<FetchedThread> = Vec::with_capacity(batch_size);
        let mut threads_upserted = 0usize;
        let mut messages_upserted = 0usize;

        while let Some(outcome) = fetches.next().await {
            match outcome {
                Ok((fetched, hist)) => {
                    update_latest_history_id(&mut latest_history_id, hist.as_deref());
                    messages_upserted += fetched.messages.len();
                    threads_upserted += 1;
                    batch.push(fetched);
                    if batch.len() >= batch_size {
                        on_batch(std::mem::replace(&mut batch, Vec::with_capacity(batch_size)))?;
                    }
                }
                Err(HearthError::NotFound(_)) => continue,
                Err(err) => return Err(err),
            }
        }
        drop(fetches);
        if !batch.is_empty() {
            on_batch(batch)?;
        }

        // Lightweight capped Gmail SPAM fetch so pre-existing Gmail-filtered spam
        // populates the dedicated Spam carve-out without ever delaying or failing inbox sync.
        if self.config.spam_sync_max_threads > 0 {
            if let Ok(spam_threads) = self
                .fetch_recent_spam_threads(
                    account,
                    self.config.spam_sync_max_threads,
                    &seen_ids,
                )
                .await
            {
                if !spam_threads.is_empty() {
                    for ft in &spam_threads {
                        messages_upserted += ft.messages.len();
                        threads_upserted += 1;
                    }
                    on_batch(spam_threads)?;
                }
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
    ) -> Result<GmailSyncDetails> {
        let mut changed_thread_ids: Vec<String> = Vec::new();
        let mut changed_seen: HashSet<String> = HashSet::new();
        let mut deleted_candidate_ids: Vec<String> = Vec::new();
        let mut deleted_seen: HashSet<String> = HashSet::new();
        let mut latest_history_id: Option<String> = None;
        let mut page_token: Option<String> = None;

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
                )
                .await?;

            if resp.status == 404 {
                // Expired or invalid historyId: fall back cleanly to full initial sync.
                return Box::pin(self.sync_initial(account, on_batch)).await;
            }
            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body));
            }

            let history: GmailHistoryListResponse =
                serde_json::from_slice(&resp.body).map_err(|e| {
                    HearthError::Serialization(format!("invalid Gmail history.list response: {e}"))
                })?;

            update_latest_history_id(&mut latest_history_id, history.history_id.as_deref());

            for record in history.history.unwrap_or_default() {
                update_latest_history_id(&mut latest_history_id, record.id.as_deref());

                for msg in record.messages.unwrap_or_default() {
                    if let Some(tid) = msg.thread_id {
                        if changed_seen.insert(tid.clone()) {
                            changed_thread_ids.push(tid);
                        }
                    }
                }
                for item in record.messages_added.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        if changed_seen.insert(tid.clone()) {
                            changed_thread_ids.push(tid);
                        }
                    }
                }
                for item in record.labels_added.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        if changed_seen.insert(tid.clone()) {
                            changed_thread_ids.push(tid);
                        }
                    }
                }
                for item in record.labels_removed.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        if changed_seen.insert(tid.clone()) {
                            changed_thread_ids.push(tid);
                        }
                    }
                }
                for item in record.messages_deleted.unwrap_or_default() {
                    if let Some(tid) = item.message.thread_id {
                        if deleted_seen.insert(tid.clone()) {
                            deleted_candidate_ids.push(tid);
                        }
                    }
                }
            }

            page_token = history.next_page_token.filter(|t| !t.is_empty());
            if page_token.is_none() {
                break;
            }
        }

        let mut fetched_threads = Vec::new();
        let mut deleted_thread_ids = Vec::new();
        let mut messages_upserted = 0usize;

        for tid in &changed_thread_ids {
            match self.fetch_thread_with_history(account, tid).await {
                Ok((fetched, hist)) => {
                    update_latest_history_id(&mut latest_history_id, hist.as_deref());
                    messages_upserted += fetched.messages.len();
                    fetched_threads.push(fetched);
                }
                Err(HearthError::NotFound(_)) => {
                    deleted_thread_ids.push(tid.clone());
                }
                Err(err) => return Err(err),
            }
        }

        for tid in deleted_candidate_ids {
            if changed_seen.contains(&tid) {
                continue;
            }
            match self.fetch_thread_with_history(account, &tid).await {
                Ok((fetched, hist)) => {
                    update_latest_history_id(&mut latest_history_id, hist.as_deref());
                    messages_upserted += fetched.messages.len();
                    fetched_threads.push(fetched);
                }
                Err(HearthError::NotFound(_)) => {
                    deleted_thread_ids.push(tid);
                }
                Err(err) => return Err(err),
            }
        }

        let result = SyncResult {
            account_id: account.id.clone(),
            new_sync_cursor: Some(
                latest_history_id.unwrap_or_else(|| start_history_id.to_string()),
            ),
            threads_upserted: fetched_threads.len(),
            messages_upserted,
            synced_at: Utc::now(),
        };

        Ok(GmailSyncDetails {
            result,
            fetched_threads,
            deleted_thread_ids,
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
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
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

        let concurrency = self.config.initial_sync_concurrency.max(1);
        let delay = self.config.initial_sync_request_delay;
        let started = tokio::time::Instant::now();
        let planned: Vec<(tokio::time::Instant, String)> = candidate_ids
            .into_iter()
            .enumerate()
            .map(|(idx, tid)| {
                let offset = delay.saturating_mul(u32::try_from(idx).unwrap_or(u32::MAX));
                (started + offset, tid)
            })
            .collect();

        let mut fetches = stream::iter(planned)
            .map(|(start_at, tid)| async move {
                tokio::time::sleep_until(start_at).await;
                self.fetch_thread_with_history(account, &tid).await
            })
            .buffered(concurrency);

        let mut out = Vec::new();
        while let Some(outcome) = fetches.next().await {
            if let Ok((fetched, _hist)) = outcome {
                let has_spam = fetched
                    .thread
                    .label_ids
                    .iter()
                    .any(|l| l == hearth_core::types::GMAIL_SPAM_LABEL);
                if has_spam && !fetched.thread.is_trashed {
                    out.push(fetched);
                }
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
            )
            .await?;
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
        }
        let profile: GmailProfileResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail profile response: {e}"))
        })?;
        Ok(profile.history_id)
    }

    async fn fetch_thread_with_history(
        &self,
        account: &Account,
        provider_thread_id: &str,
    ) -> Result<(FetchedThread, Option<String>)> {
        let tid = strip_account_prefix(&account.id, provider_thread_id);
        let path = format!("/gmail/v1/users/me/threads/{tid}");
        let mut url = self.endpoint_url(&path)?;
        url.query_pairs_mut().append_pair("format", "full");

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail thread '{tid}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
        }

        let raw_thread: GmailThreadResource = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail thread response: {e}"))
        })?;
        let history_id = raw_thread.history_id.clone();
        let fetched = gmail_thread_to_fetched(account, raw_thread)?;
        Ok((fetched, history_id))
    }

    async fn modify_thread_labels(
        &self,
        account: &Account,
        thread_id: &str,
        add_labels: &[String],
        remove_labels: &[String],
    ) -> Result<()> {
        let path = format!("/gmail/v1/users/me/threads/{thread_id}/modify");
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
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail thread '{thread_id}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
        }
        Ok(())
    }

    async fn post_thread_action(
        &self,
        account: &Account,
        thread_id: &str,
        action: &str,
    ) -> Result<()> {
        let path = format!("/gmail/v1/users/me/threads/{thread_id}/{action}");
        let url = self.endpoint_url(&path)?;
        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailMutation,
                Method::POST,
                url.as_str(),
                Some("application/json"),
                Some(b"{}".to_vec()),
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail thread '{thread_id}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
        }
        Ok(())
    }

    async fn authed_request(
        &self,
        account: &Account,
        purpose: NetworkLogPurpose,
        method: Method,
        url_str: &str,
        content_type: Option<&str>,
        body: Option<Vec<u8>>,
    ) -> Result<HttpResponse> {
        // Never auto-retry MailSend (Hard Rule #1 / send safety outbox handles send outcomes).
        let max_rate_limit_retries = if purpose == NetworkLogPurpose::MailSend {
            0
        } else {
            self.config.rate_limit_max_retries
        };

        let mut token = self.valid_access_token(&account.id).await?;
        let mut refreshed_token = false;
        let mut attempt = 0usize;

        loop {
            let resp = execute_logged_request(
                self.http_client()?,
                self.network_log.as_ref(),
                LoggedRequest {
                    provider_id: self.id(),
                    purpose,
                    method: method.clone(),
                    url: url_str,
                    bearer_token: Some(&token),
                    content_type,
                    body: body.clone(),
                },
            )
            .await?;

            if resp.status == 401 && !refreshed_token && self.has_refresh_token(&account.id)? {
                let refreshed = self.refresh_access_token(&account.id).await?;
                token = refreshed.access_token;
                refreshed_token = true;
                continue;
            }

            if attempt < max_rate_limit_retries
                && is_gmail_rate_limit_response(resp.status, &resp.body)
            {
                let backoff = compute_rate_limit_backoff(
                    self.config.rate_limit_base_backoff,
                    attempt,
                    resp.retry_after_secs,
                );
                attempt += 1;
                if !backoff.is_zero() {
                    tokio::time::sleep(backoff).await;
                }
                continue;
            }

            return Ok(resp);
        }
    }

    async fn valid_access_token(&self, account_id: &str) -> Result<String> {
        let tokens = load_tokens(self.secrets.as_ref(), account_id)?;
        let is_expiring = tokens
            .expires_at
            .is_some_and(|exp| exp <= Utc::now() + ChronoDuration::seconds(60));
        if is_expiring && tokens.refresh_token.is_some() {
            let refreshed = self.refresh_access_token(account_id).await?;
            return Ok(refreshed.access_token);
        }
        Ok(tokens.access_token)
    }

    fn has_refresh_token(&self, account_id: &str) -> Result<bool> {
        Ok(load_tokens(self.secrets.as_ref(), account_id)?
            .refresh_token
            .is_some())
    }

    fn endpoint_url(&self, path: &str) -> Result<Url> {
        let base = self.config.api_base_url.trim_end_matches('/');
        let full = format!("{base}{path}");
        Url::parse(&full)
            .map_err(|e| HearthError::InvalidUrl(format!("invalid Gmail API URL '{full}': {e}")))
    }

    fn api_error(&self, status: u16, body: &[u8]) -> HearthError {
        let msg = serde_json::from_slice::<GmailApiErrorEnvelope>(body)
            .ok()
            .and_then(|e| e.error.message)
            .map(|detail| format!("Gmail API returned HTTP {status}: {detail}"))
            .unwrap_or_else(|| format!("Gmail API returned HTTP {status}"));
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

        let raw = build_raw_send_payload_with_idempotency(account, req, idempotency_key)?;
        let thread_id = req
            .thread_id
            .as_deref()
            .map(|tid| strip_account_prefix(&account.id, tid))
            .filter(|s| !s.is_empty());

        let payload = match thread_id {
            Some(tid) => json!({ "raw": raw, "threadId": tid }),
            None => json!({ "raw": raw }),
        };
        let body = serde_json::to_vec(&payload)
            .map_err(|e| HearthError::Serialization(e.to_string()))?;

        let url = self.endpoint_url("/gmail/v1/users/me/messages/send")?;
        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSend,
                Method::POST,
                url.as_str(),
                Some("application/json"),
                Some(body),
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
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
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body));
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
            .fetch_thread_with_history(account, provider_thread_id)
            .await?;
        Ok(fetched)
    }

    async fn apply_op(&self, account: &Account, op: &Operation) -> Result<()> {
        let thread_id = resolve_provider_thread_id(account, op);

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

/// Builds a base64url-encoded RFC 2822 payload, embedding `Message-ID` and
/// `X-Hearth-Idempotency-Key` when an `idempotency_key` is supplied.
pub fn build_raw_send_payload_with_idempotency(
    account: &Account,
    req: &UserInitiatedSend,
    idempotency_key: Option<&str>,
) -> Result<String> {
    let raw = build_raw_send_payload(account, req)?;
    let Some(key) = idempotency_key.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(raw);
    };

    let clean_key = key.replace(['\r', '\n'], " ").trim().to_string();
    let msg_id = deterministic_message_id(&account.email, &clean_key);
    let extra_headers = format!("Message-ID: {msg_id}\r\nX-Hearth-Idempotency-Key: {clean_key}\r\n");

    let decoded = base64_decode_lenient(&raw)?;
    let mime_text = String::from_utf8(decoded).map_err(|e| {
        HearthError::Serialization(format!("invalid UTF-8 in generated MIME payload: {e}"))
    })?;

    let augmented = if let Some(idx) = mime_text.find("MIME-Version: 1.0\r\n") {
        let insert_at = idx + "MIME-Version: 1.0\r\n".len();
        let mut out = String::with_capacity(mime_text.len() + extra_headers.len());
        out.push_str(&mime_text[..insert_at]);
        out.push_str(&extra_headers);
        out.push_str(&mime_text[insert_at..]);
        out
    } else {
        format!("{extra_headers}{mime_text}")
    };

    Ok(base64url_encode_no_pad(augmented.as_bytes()))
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

/// Returns true when Gmail rejected the request due to a transient per-user or per-minute
/// rate/quota limit (HTTP 429, or HTTP 403 with `rateLimitExceeded`, `userRateLimitExceeded`,
/// or `"Quota exceeded"`). Non-quota 403 errors (insufficient scopes, forbidden) return false.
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
                        "ratelimitexceeded" | "userratelimitexceeded" | "quotaexceeded"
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
            {
                return true;
            }
        }
    }
    let raw = String::from_utf8_lossy(body).to_ascii_lowercase();
    raw.contains("quota exceeded")
        || raw.contains("userratelimitexceeded")
        || raw.contains("ratelimitexceeded")
}

pub(crate) fn compute_rate_limit_backoff(
    base: Duration,
    attempt: usize,
    retry_after_secs: Option<u64>,
) -> Duration {
    let shift = (attempt.min(5)) as u32;
    let exp = base.saturating_mul(1u32 << shift);
    let max_backoff = Duration::from_secs(30);
    let bounded = exp.min(max_backoff);
    match retry_after_secs {
        Some(secs) => Duration::from_secs(secs.min(30)).max(bounded),
        None => bounded,
    }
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
            client_kind: GmailOAuthClientKind::default(),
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
            client_kind: GmailOAuthClientKind::default(),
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
            client_id: "111111111111-byosecretclient.apps.googleusercontent.com".to_string(),
            client_secret: Some("SYNTHETIC-byo-secret-value".to_string()),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "222222222222-hearthsecretclient.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret-value".to_string()),
                project_id: None,
            }),
            ..GmailConfig::default()
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("byosecretclient"));
        assert!(!dbg.contains("SYNTHETIC-byo-secret-value"));
        assert!(!dbg.contains("hearthsecretclient"));
        assert!(!dbg.contains("SYNTHETIC-hearth-secret-value"));
        assert!(dbg.contains("[REDACTED]"));
        assert!(dbg.contains("1111…apps.googleusercontent.com"));
        assert!(dbg.contains("2222…apps.googleusercontent.com"));
    }
}
