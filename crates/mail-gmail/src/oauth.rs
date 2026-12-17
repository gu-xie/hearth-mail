//! Gmail OAuth 2.0 loopback + PKCE (S256) flow, token exchange, and refresh.

use std::fmt;
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use hearth_core::{HearthError, NetworkLogPurpose, Result, SecretStore};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use crate::client_config::GmailOAuthClientKind;
use crate::crypto::{generate_oauth_state, generate_pkce_s256};
use crate::network::{execute_logged_request, LoggedRequest, NetworkLogSink};

pub const DEFAULT_GOOGLE_OAUTH_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const DEFAULT_GOOGLE_OAUTH_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const DEFAULT_GOOGLE_OAUTH_REVOKE_URL: &str = "https://oauth2.googleapis.com/revoke";
pub const GMAIL_MODIFY_SCOPE: &str = "https://www.googleapis.com/auth/gmail.modify";
/// Default scopes requested by bring-your-own Google OAuth clients at sign-in.
pub const DEFAULT_GMAIL_SCOPES: &[&str] = &[
    GMAIL_MODIFY_SCOPE,
    "https://www.googleapis.com/auth/gmail.send",
    GOOGLE_PEOPLE_CONTACTS_SCOPE,
    GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
];
/// Scopes requested by the built-in official Hearth Google OAuth client at sign-in:
/// Gmail access plus read-only saved contacts and Other contacts.
pub const HEARTH_GMAIL_SCOPES: &[&str] = &[
    GMAIL_MODIFY_SCOPE,
    GOOGLE_PEOPLE_CONTACTS_SCOPE,
    GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
];
/// Read-only Google People scope for saved contacts.
pub const GOOGLE_PEOPLE_CONTACTS_SCOPE: &str = "https://www.googleapis.com/auth/contacts.readonly";
/// Read-only Google People scope for "Other contacts".
pub const GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE: &str =
    "https://www.googleapis.com/auth/contacts.other.readonly";
/// Read-only Google People contacts scopes requested at sign-in and via incremental consent.
pub const GOOGLE_PEOPLE_SCOPES: &[&str] = &[
    GOOGLE_PEOPLE_CONTACTS_SCOPE,
    GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
];
/// Read-only Google Calendar scope for listing the user's calendars.
pub const GOOGLE_CALENDAR_LIST_READONLY_SCOPE: &str =
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
/// Read/write Google Calendar scope for syncing, creating, editing, and RSVPing to events.
pub const GOOGLE_CALENDAR_EVENTS_SCOPE: &str = "https://www.googleapis.com/auth/calendar.events";
/// Google Calendar scopes requested exclusively via incremental opt-in consent.
pub const GOOGLE_CALENDAR_SCOPES: &[&str] = &[
    GOOGLE_CALENDAR_LIST_READONLY_SCOPE,
    GOOGLE_CALENDAR_EVENTS_SCOPE,
];

/// Returns the `SecretStore` key used to store OAuth tokens for a Gmail account.
pub fn token_secret_key(account_id: &str) -> String {
    format!("hearth.gmail.{account_id}.tokens")
}

/// Returns the isolated `SecretStore` key used to store incremental-consent Google People tokens
/// for `account_id` without ever overwriting or revoking the account's Gmail mail tokens.
pub fn people_token_secret_key(account_id: &str) -> String {
    format!("hearth.gmail.{account_id}.people_tokens")
}

/// Returns the isolated `SecretStore` key used to store incremental-consent Google Calendar tokens
/// for `account_id` without ever overwriting or revoking the account's Gmail mail tokens.
pub fn calendar_token_secret_key(account_id: &str) -> String {
    format!("hearth.gmail.{account_id}.calendar_tokens")
}

/// Summary of which Google contacts OAuth scopes are explicitly granted on a token or account.
///
/// Missing or empty `scope` values on legacy tokens are treated as unknown (not granted).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct GooglePeopleScopeStatus {
    /// `https://www.googleapis.com/auth/contacts.readonly` (saved contacts).
    pub saved_contacts: bool,
    /// `https://www.googleapis.com/auth/contacts.other.readonly` (Other contacts).
    pub other_contacts: bool,
}

impl GooglePeopleScopeStatus {
    /// Inspects `tokens.scope` for granted Google contacts scopes.
    pub fn from_tokens(tokens: &OAuthTokens) -> Self {
        Self {
            saved_contacts: token_has_scope(tokens, GOOGLE_PEOPLE_CONTACTS_SCOPE),
            other_contacts: token_has_scope(tokens, GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE),
        }
    }

    /// Returns `true` when at least one contacts scope is granted.
    pub fn any_granted(&self) -> bool {
        self.saved_contacts || self.other_contacts
    }

    /// Returns `true` when both saved contacts and Other contacts scopes are granted.
    pub fn all_granted(&self) -> bool {
        self.saved_contacts && self.other_contacts
    }

    /// Returns `true` when exactly one of the two contacts scopes is granted.
    pub fn is_partial(&self) -> bool {
        self.saved_contacts != self.other_contacts
    }
}

/// Returns `true` when `tokens.scope` explicitly includes `required_scope`.
///
/// Missing or empty `scope` values are treated as unknown (returns `false`).
pub fn token_has_scope(tokens: &OAuthTokens, required_scope: &str) -> bool {
    tokens
        .scope
        .as_deref()
        .is_some_and(|raw| raw.split_whitespace().any(|s| s == required_scope))
}

/// Returns `true` when `tokens.scope` explicitly includes `GMAIL_MODIFY_SCOPE`.
pub fn token_has_gmail_modify_scope(tokens: &OAuthTokens) -> bool {
    token_has_scope(tokens, GMAIL_MODIFY_SCOPE)
}

/// Returns `true` when `tokens` explicitly includes at least one Google People contacts scope.
///
/// Missing or empty `scope` values are treated as unknown (returns `false`).
pub fn token_has_any_people_scope(tokens: &OAuthTokens) -> bool {
    GOOGLE_PEOPLE_SCOPES
        .iter()
        .any(|scope| token_has_scope(tokens, scope))
}

/// Returns `true` when `tokens` explicitly includes Google Calendar list and events scopes
/// (or the umbrella `https://www.googleapis.com/auth/calendar` scope).
pub fn token_has_calendar_scopes(tokens: &OAuthTokens) -> bool {
    if token_has_scope(tokens, "https://www.googleapis.com/auth/calendar") {
        return true;
    }
    token_has_scope(tokens, GOOGLE_CALENDAR_LIST_READONLY_SCOPE)
        && token_has_scope(tokens, GOOGLE_CALENDAR_EVENTS_SCOPE)
}

/// Returns the granted Google contacts scopes for `tokens`.
pub fn token_people_scope_status(tokens: &OAuthTokens) -> GooglePeopleScopeStatus {
    GooglePeopleScopeStatus::from_tokens(tokens)
}

/// OAuth 2.0 token bundle persisted exclusively in `SecretStore`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthTokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub token_type: String,
    pub scope: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub client_kind: GmailOAuthClientKind,
}

impl fmt::Debug for OAuthTokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthTokens")
            .field("access_token", &"[REDACTED]")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("token_type", &self.token_type)
            .field("scope", &self.scope)
            .field("expires_at", &self.expires_at)
            .field("client_kind", &self.client_kind)
            .finish()
    }
}

/// Callback parameters captured by the local loopback OAuth listener.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthCallback {
    pub code: String,
    pub state: String,
    pub redirect_uri: String,
}

/// Active loopback OAuth session waiting for the browser redirect.
pub struct OAuthFlowSession {
    pub authorize_url: String,
    pub loopback_redirect_uri: String,
    pub state: String,
    pub code_verifier: String,
    pub code_challenge: String,
    listener: TcpListener,
}

impl OAuthFlowSession {
    /// Waits for the loopback HTTP redirect, verifies `state`, and returns the authorization code.
    pub async fn wait_for_callback(self, timeout: Duration) -> Result<OAuthCallback> {
        let listener = self.listener;
        let expected_state = self.state;
        let redirect_uri = self.loopback_redirect_uri;

        tokio::time::timeout(timeout, async move {
            loop {
                let (mut stream, _) = listener.accept().await?;
                let mut buf = [0u8; 8192];
                let mut total = 0usize;
                loop {
                    let n = stream.read(&mut buf[total..]).await?;
                    if n == 0 {
                        break;
                    }
                    total += n;
                    if buf[..total].windows(4).any(|w| w == b"\r\n\r\n") || total == buf.len() {
                        break;
                    }
                }

                let raw_req = String::from_utf8_lossy(&buf[..total]);
                let request_line = raw_req.lines().next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let target = parts.next().unwrap_or("/");

                if target.starts_with("/favicon.ico") {
                    let _ = stream
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    let _ = stream.flush().await;
                    continue;
                }

                if method != "GET" {
                    send_html_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        "<html><body>Unsupported HTTP method.</body></html>",
                    )
                    .await;
                    return Err(HearthError::Provider {
                        provider: "gmail".to_string(),
                        message: "OAuth loopback callback received non-GET request".to_string(),
                    });
                }

                let parsed = Url::parse(&format!("http://127.0.0.1{target}")).map_err(|e| {
                    HearthError::InvalidUrl(format!("invalid OAuth callback target: {e}"))
                })?;

                let mut code: Option<String> = None;
                let mut state: Option<String> = None;
                let mut oauth_error: Option<String> = None;
                let mut oauth_error_description: Option<String> = None;
                for (k, v) in parsed.query_pairs() {
                    match k.as_ref() {
                        "code" => code = Some(v.into_owned()),
                        "state" => state = Some(v.into_owned()),
                        "error" => oauth_error = Some(v.into_owned()),
                        "error_description" => oauth_error_description = Some(v.into_owned()),
                        _ => {}
                    }
                }

                if let Some(err) = oauth_error {
                    send_html_response(
                        &mut stream,
                        "400 Bad Request",
                        "<html><body>Authorization was denied or cancelled. You may close this window.</body></html>",
                    )
                    .await;
                    let detail = match oauth_error_description
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(desc) => format!("OAuth authorization error: {err}: {desc}"),
                        None => format!("OAuth authorization error: {err}"),
                    };
                    return Err(HearthError::Provider {
                        provider: "gmail".to_string(),
                        message: detail,
                    });
                }

                let received_state = match state {
                    Some(s) if s == expected_state => s,
                    _ => {
                        send_html_response(
                            &mut stream,
                            "400 Bad Request",
                            "<html><body>OAuth state verification failed. You may close this window.</body></html>",
                        )
                        .await;
                        return Err(HearthError::Provider {
                            provider: "gmail".to_string(),
                            message: "OAuth state mismatch".to_string(),
                        });
                    }
                };

                let auth_code = match code {
                    Some(c) if !c.trim().is_empty() => c,
                    _ => {
                        send_html_response(
                            &mut stream,
                            "400 Bad Request",
                            "<html><body>Missing authorization code. You may close this window.</body></html>",
                        )
                        .await;
                        return Err(HearthError::Provider {
                            provider: "gmail".to_string(),
                            message: "OAuth callback missing code parameter".to_string(),
                        });
                    }
                };

                send_html_response(
                    &mut stream,
                    "200 OK",
                    "<html><body><h1>Hearth Mail connected</h1><p>Authorization complete. You may close this window and return to Hearth Mail.</p></body></html>",
                )
                .await;

                return Ok(OAuthCallback {
                    code: auth_code,
                    state: received_state,
                    redirect_uri,
                });
            }
        })
        .await
        .map_err(|_| HearthError::Provider {
            provider: "gmail".to_string(),
            message: "timed out waiting for OAuth loopback callback".to_string(),
        })?
    }
}

async fn send_html_response(stream: &mut tokio::net::TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
}

#[derive(Debug, Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    token_type: Option<String>,
    scope: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleOAuthErrorBody {
    error: Option<String>,
    error_description: Option<String>,
}

/// Binds a local `127.0.0.1:0` loopback listener and constructs the PKCE S256 authorization URL.
pub async fn start_oauth_flow(
    oauth_auth_url: &str,
    client_id: &str,
    scopes: &[String],
) -> Result<OAuthFlowSession> {
    start_oauth_flow_with_hint(oauth_auth_url, client_id, scopes, None).await
}

/// Same as [`start_oauth_flow`], optionally attaching a Google `login_hint` email so
/// in-place Reconnect pre-selects the right Google account.
pub async fn start_oauth_flow_with_hint(
    oauth_auth_url: &str,
    client_id: &str,
    scopes: &[String],
    login_hint: Option<&str>,
) -> Result<OAuthFlowSession> {
    if client_id.trim().is_empty() {
        return Err(HearthError::Config(
            "Gmail OAuth client_id cannot be empty".to_string(),
        ));
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let loopback_redirect_uri = format!("http://127.0.0.1:{}/oauth/callback", addr.port());

    let pkce = generate_pkce_s256();
    let state = generate_oauth_state();
    let authorize_url = build_authorize_url_with_hint(
        oauth_auth_url,
        client_id,
        &loopback_redirect_uri,
        scopes,
        &state,
        &pkce.code_challenge,
        login_hint,
    )?;

    Ok(OAuthFlowSession {
        authorize_url,
        loopback_redirect_uri,
        state,
        code_verifier: pkce.code_verifier,
        code_challenge: pkce.code_challenge,
        listener,
    })
}

/// Binds a local `127.0.0.1:0` loopback listener and constructs an incremental-consent PKCE S256
/// authorization URL (`include_granted_scopes=true`, optional `login_hint`).
pub async fn start_incremental_oauth_flow(
    oauth_auth_url: &str,
    client_id: &str,
    scopes: &[String],
    login_hint: Option<&str>,
) -> Result<OAuthFlowSession> {
    if client_id.trim().is_empty() {
        return Err(HearthError::Config(
            "Gmail OAuth client_id cannot be empty".to_string(),
        ));
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let loopback_redirect_uri = format!("http://127.0.0.1:{}/oauth/callback", addr.port());

    let pkce = generate_pkce_s256();
    let state = generate_oauth_state();
    let authorize_url = build_incremental_authorize_url(
        oauth_auth_url,
        client_id,
        &loopback_redirect_uri,
        scopes,
        &state,
        &pkce.code_challenge,
        login_hint,
    )?;

    Ok(OAuthFlowSession {
        authorize_url,
        loopback_redirect_uri,
        state,
        code_verifier: pkce.code_verifier,
        code_challenge: pkce.code_challenge,
        listener,
    })
}

/// Builds the Google OAuth 2.0 authorization URL with PKCE S256 parameters.
pub fn build_authorize_url(
    oauth_auth_url: &str,
    client_id: &str,
    redirect_uri: &str,
    scopes: &[String],
    state: &str,
    code_challenge: &str,
) -> Result<String> {
    build_authorize_url_with_hint(
        oauth_auth_url,
        client_id,
        redirect_uri,
        scopes,
        state,
        code_challenge,
        None,
    )
}

/// Builds the Google OAuth 2.0 authorization URL with optional `login_hint`.
pub fn build_authorize_url_with_hint(
    oauth_auth_url: &str,
    client_id: &str,
    redirect_uri: &str,
    scopes: &[String],
    state: &str,
    code_challenge: &str,
    login_hint: Option<&str>,
) -> Result<String> {
    let mut url = Url::parse(oauth_auth_url)
        .map_err(|e| HearthError::InvalidUrl(format!("invalid oauth_auth_url: {e}")))?;
    let scope_str = scopes.join(" ");
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", &scope_str)
            .append_pair("state", state)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("access_type", "offline")
            .append_pair("prompt", "select_account consent");
        if let Some(hint) = login_hint.map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("login_hint", hint);
        }
    }
    Ok(url.into())
}

/// Builds a Google OAuth 2.0 incremental-consent authorization URL with PKCE S256,
/// `include_granted_scopes=true`, and optional `login_hint` for the target mailbox.
pub fn build_incremental_authorize_url(
    oauth_auth_url: &str,
    client_id: &str,
    redirect_uri: &str,
    scopes: &[String],
    state: &str,
    code_challenge: &str,
    login_hint: Option<&str>,
) -> Result<String> {
    let mut url = Url::parse(oauth_auth_url)
        .map_err(|e| HearthError::InvalidUrl(format!("invalid oauth_auth_url: {e}")))?;
    let scope_str = scopes.join(" ");
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", &scope_str)
            .append_pair("state", state)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("access_type", "offline")
            .append_pair("include_granted_scopes", "true")
            .append_pair("prompt", "consent");
        if let Some(hint) = login_hint.map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("login_hint", hint);
        }
    }
    Ok(url.into())
}

/// Exchanges an OAuth authorization code + PKCE `code_verifier` for tokens and stores them in `SecretStore`
/// tagged as `GmailOAuthClientKind::BringYourOwn`.
#[allow(clippy::too_many_arguments)]
pub async fn exchange_code(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    provider_id: &str,
    oauth_token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    account_id: &str,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<OAuthTokens> {
    exchange_code_for_kind(
        client,
        sink,
        secrets,
        provider_id,
        oauth_token_url,
        client_id,
        client_secret,
        account_id,
        code,
        code_verifier,
        redirect_uri,
        GmailOAuthClientKind::BringYourOwn,
    )
    .await
}

/// Exchanges an OAuth authorization code + PKCE `code_verifier` for tokens and stores them in `SecretStore`
/// with the specified `client_kind`.
#[allow(clippy::too_many_arguments)]
pub async fn exchange_code_for_kind(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    provider_id: &str,
    oauth_token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    account_id: &str,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    client_kind: GmailOAuthClientKind,
) -> Result<OAuthTokens> {
    let key = token_secret_key(account_id);
    exchange_code_to_secret_key(
        client,
        sink,
        secrets,
        provider_id,
        oauth_token_url,
        client_id,
        client_secret,
        &key,
        code,
        code_verifier,
        redirect_uri,
        client_kind,
    )
    .await
}

/// Exchanges an OAuth authorization code + PKCE `code_verifier` for tokens without persisting
/// them to `SecretStore`.
#[allow(clippy::too_many_arguments)]
pub async fn exchange_code_without_saving(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    provider_id: &str,
    oauth_token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    client_kind: GmailOAuthClientKind,
) -> Result<OAuthTokens> {
    let form_body = {
        let mut serializer = url::form_urlencoded::Serializer::new(String::new());
        serializer
            .append_pair("grant_type", "authorization_code")
            .append_pair("code", code)
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("code_verifier", code_verifier);
        if let Some(secret) = client_secret.filter(|s| !s.is_empty()) {
            serializer.append_pair("client_secret", secret);
        }
        serializer.finish().into_bytes()
    };

    let resp = execute_logged_request(
        client,
        sink,
        LoggedRequest {
            provider_id,
            purpose: NetworkLogPurpose::OAuth,
            method: Method::POST,
            url: oauth_token_url,
            bearer_token: None,
            content_type: Some("application/x-www-form-urlencoded"),
            body: Some(form_body),
            retry_attempt: None,
        },
    )
    .await?;

    if !(200..300).contains(&resp.status) {
        return Err(parse_oauth_error(
            provider_id,
            resp.status,
            &resp.body,
            resp.retry_after_secs,
        ));
    }

    let parsed: GoogleTokenResponse = serde_json::from_slice(&resp.body)
        .map_err(|e| HearthError::Serialization(format!("invalid OAuth token response: {e}")))?;

    Ok(OAuthTokens {
        access_token: parsed.access_token,
        refresh_token: parsed.refresh_token,
        token_type: parsed.token_type.unwrap_or_else(|| "Bearer".to_string()),
        scope: parsed.scope,
        expires_at: parsed
            .expires_in
            .map(|secs| Utc::now() + ChronoDuration::seconds(secs)),
        client_kind,
    })
}

/// Exchanges an OAuth authorization code + PKCE `code_verifier` for tokens and stores them in
/// `SecretStore` under an explicit `secret_key`.
#[allow(clippy::too_many_arguments)]
pub async fn exchange_code_to_secret_key(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    provider_id: &str,
    oauth_token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    secret_key: &str,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    client_kind: GmailOAuthClientKind,
) -> Result<OAuthTokens> {
    let tokens = exchange_code_without_saving(
        client,
        sink,
        provider_id,
        oauth_token_url,
        client_id,
        client_secret,
        code,
        code_verifier,
        redirect_uri,
        client_kind,
    )
    .await?;

    save_tokens_at_key(secrets, secret_key, &tokens)?;
    Ok(tokens)
}

/// Refreshes the stored OAuth access token using the account's persisted `refresh_token` and
/// updates `SecretStore`.
#[allow(clippy::too_many_arguments)]
pub async fn refresh_access_token(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    provider_id: &str,
    oauth_token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    account_id: &str,
) -> Result<OAuthTokens> {
    let key = token_secret_key(account_id);
    refresh_access_token_at_key(
        client,
        sink,
        secrets,
        provider_id,
        oauth_token_url,
        client_id,
        client_secret,
        &key,
    )
    .await
}

/// Refreshes an OAuth token bundle stored under an explicit `secret_key`.
#[allow(clippy::too_many_arguments)]
pub async fn refresh_access_token_at_key(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    provider_id: &str,
    oauth_token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    secret_key: &str,
) -> Result<OAuthTokens> {
    let existing = load_tokens_at_key(secrets, secret_key)?;
    let refresh_token = existing.refresh_token.clone().ok_or_else(|| {
        HearthError::AuthDeadToken {
            provider: provider_id.to_string(),
            reason: "no refresh token available; reconnect required".to_string(),
        }
    })?;

    let form_body = {
        let mut serializer = url::form_urlencoded::Serializer::new(String::new());
        serializer
            .append_pair("grant_type", "refresh_token")
            .append_pair("refresh_token", &refresh_token)
            .append_pair("client_id", client_id);
        if let Some(secret) = client_secret.filter(|s| !s.is_empty()) {
            serializer.append_pair("client_secret", secret);
        }
        serializer.finish().into_bytes()
    };

    let resp = execute_logged_request(
        client,
        sink,
        LoggedRequest {
            provider_id,
            purpose: NetworkLogPurpose::OAuth,
            method: Method::POST,
            url: oauth_token_url,
            bearer_token: None,
            content_type: Some("application/x-www-form-urlencoded"),
            body: Some(form_body),
            retry_attempt: None,
        },
    )
    .await?;

    if !(200..300).contains(&resp.status) {
        return Err(parse_oauth_error(
            provider_id,
            resp.status,
            &resp.body,
            resp.retry_after_secs,
        ));
    }

    let parsed: GoogleTokenResponse = serde_json::from_slice(&resp.body)
        .map_err(|e| HearthError::Serialization(format!("invalid OAuth refresh response: {e}")))?;

    let updated = OAuthTokens {
        access_token: parsed.access_token,
        refresh_token: parsed.refresh_token.or(existing.refresh_token),
        token_type: parsed.token_type.unwrap_or(existing.token_type),
        scope: parsed.scope.or(existing.scope),
        expires_at: parsed
            .expires_in
            .map(|secs| Utc::now() + ChronoDuration::seconds(secs)),
        client_kind: existing.client_kind,
    };

    save_tokens_at_key(secrets, secret_key, &updated)?;
    Ok(updated)
}

/// Revokes the stored Google OAuth token for `account_id` at `oauth_revoke_url`.
///
/// Prefers `refresh_token` (revoking the full grant at Google) and falls back to `access_token`.
/// Returns `Ok(true)` when a token was revoked, `Ok(false)` when no OAuth token is stored for
/// `account_id`, or `Err` when the revoke endpoint fails or returns a non-2xx response.
pub async fn revoke_token(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    provider_id: &str,
    oauth_revoke_url: &str,
    account_id: &str,
) -> Result<bool> {
    let key = token_secret_key(account_id);
    let Some(raw) = secrets.get_secret(&key)? else {
        return Ok(false);
    };
    let tokens: OAuthTokens = serde_json::from_str(&raw)
        .map_err(|e| HearthError::Serialization(format!("invalid stored OAuth tokens: {e}")))?;

    let token_to_revoke = tokens
        .refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let trimmed = tokens.access_token.trim();
            (!trimmed.is_empty()).then_some(trimmed)
        });

    let Some(token) = token_to_revoke else {
        return Ok(false);
    };

    let form_body = {
        let mut serializer = url::form_urlencoded::Serializer::new(String::new());
        serializer.append_pair("token", token);
        serializer.finish().into_bytes()
    };

    let resp = execute_logged_request(
        client,
        sink,
        LoggedRequest {
            provider_id,
            purpose: NetworkLogPurpose::OAuth,
            method: Method::POST,
            url: oauth_revoke_url,
            bearer_token: None,
            content_type: Some("application/x-www-form-urlencoded"),
            body: Some(form_body),
            retry_attempt: None,
        },
    )
    .await?;

    if !(200..300).contains(&resp.status) {
        return Err(parse_oauth_error(
            provider_id,
            resp.status,
            &resp.body,
            resp.retry_after_secs,
        ));
    }

    Ok(true)
}

pub fn save_tokens(
    secrets: &dyn SecretStore,
    account_id: &str,
    tokens: &OAuthTokens,
) -> Result<()> {
    let key = token_secret_key(account_id);
    save_tokens_at_key(secrets, &key, tokens)
}

pub fn load_tokens(secrets: &dyn SecretStore, account_id: &str) -> Result<OAuthTokens> {
    let key = token_secret_key(account_id);
    load_tokens_at_key(secrets, &key)
}

pub fn save_tokens_at_key(
    secrets: &dyn SecretStore,
    secret_key: &str,
    tokens: &OAuthTokens,
) -> Result<()> {
    let serialized =
        serde_json::to_string(tokens).map_err(|e| HearthError::Serialization(e.to_string()))?;
    secrets.set_secret(secret_key, &serialized)
}

pub fn load_tokens_at_key(secrets: &dyn SecretStore, secret_key: &str) -> Result<OAuthTokens> {
    let raw = secrets.get_secret(secret_key)?.ok_or_else(|| {
        HearthError::SecretStore("missing stored Google OAuth tokens in SecretStore".to_string())
    })?;
    serde_json::from_str(&raw)
        .map_err(|e| HearthError::Serialization(format!("invalid stored OAuth tokens: {e}")))
}

fn is_dead_token_oauth_code(code: &str) -> bool {
    matches!(
        code.trim().to_ascii_lowercase().as_str(),
        "invalid_grant" | "unauthorized_client" | "invalid_client" | "invalid_token"
    )
}

fn parse_oauth_error(
    provider_id: &str,
    status: u16,
    body: &[u8],
    retry_after_secs: Option<u64>,
) -> HearthError {
    let parsed = serde_json::from_slice::<GoogleOAuthErrorBody>(body).ok();
    let error_code = parsed
        .as_ref()
        .and_then(|e| e.error.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let error_desc = parsed
        .as_ref()
        .and_then(|e| e.error_description.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let detail = match (&error_code, &error_desc) {
        (Some(e), Some(d)) => format!("{e}: {d}"),
        (Some(e), None) => e.clone(),
        _ => format!("OAuth endpoint returned HTTP {status}"),
    };

    if status == 429 || crate::is_gmail_rate_limit_response(status, body) {
        return HearthError::RateLimited {
            provider: provider_id.to_string(),
            retry_after_secs: retry_after_secs.unwrap_or(10).max(1),
            message: detail,
        };
    }

    if status == 401
        || error_code
            .as_deref()
            .is_some_and(is_dead_token_oauth_code)
    {
        return HearthError::AuthDeadToken {
            provider: provider_id.to_string(),
            reason: detail,
        };
    }

    HearthError::Provider {
        provider: provider_id.to_string(),
        message: detail,
    }
}
