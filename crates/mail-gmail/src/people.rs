//! Google People API client for Hearth Mail's official Google OAuth accounts.
//!
//! Privacy invariants:
//! - Requests ONLY `names` and `emailAddresses` (`personFields` / `readMask`).
//! - Uses isolated `hearth.gmail.<account_id>.people_tokens` storage for standalone Contacts
//!   authorization so existing Gmail mail tokens are never overwritten, revoked, or forced to
//!   re-sign-in, and falls back to the account's main Gmail token when contacts scopes were
//!   granted at sign-in.
//! - Every HTTP call goes through `execute_logged_request`, logging host, path, status, and bytes
//!   only — never email addresses, display names, or query strings.
//! - Never logs email addresses or display names in error messages or tracing output.

use std::collections::HashSet;

use chrono::{Duration as ChronoDuration, Utc};
use hearth_core::contact_index::OptionalContactCard;
use hearth_core::{HearthError, NetworkLogPurpose, Result, SecretStore};
use reqwest::Method;
use serde::Deserialize;
use url::Url;

use crate::client_config::{GmailOAuthClient, LEGACY_BYO_RECONNECT_MESSAGE};
use crate::network::{execute_logged_request, HttpResponse, LoggedRequest, NetworkLogSink};
use crate::oauth::{
    load_tokens_at_key, people_token_secret_key, refresh_access_token_at_key,
    token_has_any_people_scope, token_has_scope, token_secret_key, GooglePeopleScopeStatus,
    OAuthTokens, GMAIL_MODIFY_SCOPE, GOOGLE_CALENDAR_LIST_READONLY_SCOPE,
    GOOGLE_PEOPLE_CONTACTS_SCOPE,
};

pub const DEFAULT_GOOGLE_PEOPLE_API_BASE_URL: &str = "https://people.googleapis.com";
/// Exact user-facing error message when incremental contacts consent signs into a different Google
/// account than the target mailbox.
pub const DIFFERENT_ACCOUNT_ERROR_MESSAGE: &str = "Signed in as a different account";
const PEOPLE_PROVIDER_ID: &str = "google_people";
const PEOPLE_PAGE_SIZE: usize = 1000;
const MAX_PEOPLE_PAGES: usize = 50;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailProfileEmailResponse {
    #[serde(default)]
    email_address: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CalendarPrimaryEntryResponse {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    primary: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleConnectionsResponse {
    #[serde(default)]
    connections: Vec<PeoplePerson>,
    #[serde(default)]
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeoplePerson {
    #[serde(default)]
    names: Vec<PeopleName>,
    #[serde(default)]
    email_addresses: Vec<PeopleEmailAddress>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleName {
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    metadata: Option<PeopleFieldMetadata>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleEmailAddress {
    #[serde(default)]
    value: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeopleFieldMetadata {
    #[serde(default)]
    primary: Option<bool>,
}

/// Extracts name-and-email-only [`OptionalContactCard`] entries from a list of Google People
/// saved contact resources (`connections`).
pub(crate) fn people_to_contact_cards(people: Vec<PeoplePerson>) -> Vec<OptionalContactCard> {
    let mut cards = Vec::new();
    for person in people {
        let mut emails = Vec::new();
        let mut seen_lower = HashSet::new();
        for item in person.email_addresses {
            let Some(raw) = item.value else {
                continue;
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let lower = trimmed.to_ascii_lowercase();
            if seen_lower.insert(lower) {
                emails.push(trimmed.to_string());
            }
        }
        if emails.is_empty() {
            continue;
        }

        let primary_name = person
            .names
            .iter()
            .find(|n| n.metadata.as_ref().and_then(|m| m.primary) == Some(true))
            .and_then(|n| n.display_name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let display_name = primary_name.or_else(|| {
            person
                .names
                .into_iter()
                .filter_map(|n| n.display_name)
                .map(|s| s.trim().to_string())
                .find(|s| !s.is_empty())
        });

        cards.push(OptionalContactCard {
            display_name,
            emails,
        });
    }
    cards
}

fn people_scope_count(tokens: &OAuthTokens) -> u8 {
    let status = GooglePeopleScopeStatus::from_tokens(tokens);
    u8::from(status.saved_contacts)
}

/// Resolves which `SecretStore` key holds official Google People-authorized tokens for
/// `account_id`.
///
/// Legacy BYO tokens and tokens with missing or empty `scope` are ignored so they are never used
/// or refreshed against the official client.
pub(crate) fn resolve_people_token_key(
    secrets: &dyn SecretStore,
    account_id: &str,
) -> Option<(String, OAuthTokens)> {
    let dedicated_key = people_token_secret_key(account_id);
    let dedicated = load_tokens_at_key(secrets, &dedicated_key)
        .ok()
        .filter(|t| t.is_official() && token_has_any_people_scope(t))
        .map(|tokens| (dedicated_key, tokens));

    let main_key = token_secret_key(account_id);
    let main = load_tokens_at_key(secrets, &main_key)
        .ok()
        .filter(|t| t.is_official() && token_has_any_people_scope(t))
        .map(|tokens| (main_key, tokens));

    match (dedicated, main) {
        (Some(d), Some(m)) => {
            if people_scope_count(&m.1) > people_scope_count(&d.1) {
                Some(m)
            } else {
                Some(d)
            }
        }
        (Some(d), None) => Some(d),
        (None, Some(m)) => Some(m),
        (None, None) => None,
    }
}

/// Returns which Google contacts scopes are currently granted on the resolved People token for
/// `account_id`.
pub(crate) fn people_scope_status_for_account(
    secrets: &dyn SecretStore,
    account_id: &str,
) -> GooglePeopleScopeStatus {
    resolve_people_token_key(secrets, account_id)
        .map(|(_, tokens)| GooglePeopleScopeStatus::from_tokens(&tokens))
        .unwrap_or_default()
}

fn people_endpoint_url(base_url: &str, path: &str) -> Result<Url> {
    let base = base_url.trim_end_matches('/');
    let full = format!("{base}{path}");
    Url::parse(&full).map_err(|_| HearthError::InvalidUrl("invalid Google People API URL".into()))
}

fn people_api_error(status: u16) -> HearthError {
    let message = match status {
        401 => "Google contacts authorization expired. Grant access again in Settings → Contacts to reconnect."
            .to_string(),
        403 => "Google contacts access was denied (HTTP 403). Ensure contacts permission was granted for this account and try again."
            .to_string(),
        429 => "Google People API rate limit reached (HTTP 429). Try refreshing again shortly."
            .to_string(),
        _ => format!("Google People API returned HTTP {status}"),
    };
    HearthError::Provider {
        provider: PEOPLE_PROVIDER_ID.to_string(),
        message,
    }
}

async fn fetch_gmail_profile_email_with_token(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    gmail_api_base_url: &str,
    access_token: &str,
) -> Result<Option<String>> {
    let url = people_endpoint_url(gmail_api_base_url, "/gmail/v1/users/me/profile")?;
    let resp = execute_logged_request(
        http,
        sink,
        LoggedRequest {
            provider_id: PEOPLE_PROVIDER_ID,
            purpose: NetworkLogPurpose::OAuth,
            method: Method::GET,
            url: url.as_str(),
            bearer_token: Some(access_token),
            content_type: None,
            body: None,
            retry_attempt: None,
        },
    )
    .await?;
    if !(200..300).contains(&resp.status) {
        return Ok(None);
    }
    let parsed: GmailProfileEmailResponse = serde_json::from_slice(&resp.body)
        .map_err(|_| HearthError::Serialization("invalid Gmail profile response".to_string()))?;
    Ok(parsed
        .email_address
        .map(|e| e.trim().to_string())
        .filter(|e| !e.is_empty()))
}

async fn fetch_people_me_emails_with_token(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    people_api_base_url: &str,
    access_token: &str,
) -> Result<Vec<String>> {
    let mut url = people_endpoint_url(people_api_base_url, "/v1/people/me")?;
    url.query_pairs_mut()
        .append_pair("personFields", "emailAddresses");
    let resp = execute_logged_request(
        http,
        sink,
        LoggedRequest {
            provider_id: PEOPLE_PROVIDER_ID,
            purpose: NetworkLogPurpose::OAuth,
            method: Method::GET,
            url: url.as_str(),
            bearer_token: Some(access_token),
            content_type: None,
            body: None,
            retry_attempt: None,
        },
    )
    .await?;
    if !(200..300).contains(&resp.status) {
        return Ok(Vec::new());
    }
    let parsed: PeoplePerson = serde_json::from_slice(&resp.body).map_err(|_| {
        HearthError::Serialization("invalid Google People profile response".to_string())
    })?;
    Ok(parsed
        .email_addresses
        .into_iter()
        .filter_map(|item| item.value)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect())
}

async fn fetch_calendar_primary_email_with_token(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    calendar_api_base_url: &str,
    access_token: &str,
) -> Result<Option<String>> {
    let url =
        people_endpoint_url(calendar_api_base_url, "/calendar/v3/users/me/calendarList/primary")?;
    let resp = execute_logged_request(
        http,
        sink,
        LoggedRequest {
            provider_id: PEOPLE_PROVIDER_ID,
            purpose: NetworkLogPurpose::OAuth,
            method: Method::GET,
            url: url.as_str(),
            bearer_token: Some(access_token),
            content_type: None,
            body: None,
            retry_attempt: None,
        },
    )
    .await?;
    if !(200..300).contains(&resp.status) {
        return Ok(None);
    }
    let parsed: CalendarPrimaryEntryResponse = serde_json::from_slice(&resp.body).map_err(|_| {
        HearthError::Serialization("invalid Google Calendar primary entry response".to_string())
    })?;
    if parsed.primary == Some(false) {
        return Ok(None);
    }
    Ok(parsed.id.map(|s| s.trim().to_string()).filter(|s| {
        let lower = s.to_ascii_lowercase();
        !lower.is_empty()
            && lower.contains('@')
            && !lower.ends_with("@group.calendar.google.com")
            && !lower.ends_with("@resource.calendar.google.com")
    }))
}

/// Verifies that a newly exchanged token belongs to `expected_email` (case-insensitive) using only
/// the scopes actually present on `tokens` (never trusting `login_hint` as proof of identity).
///
/// Checks, in order of granted scopes:
/// 1. `gmail.modify` -> `GET /gmail/v1/users/me/profile`
/// 2. `contacts.readonly` -> `GET /v1/people/me?personFields=emailAddresses`
/// 3. `calendar.calendarlist.readonly` -> `GET /calendar/v3/users/me/calendarList/primary`
///
/// Fails closed if no granted scope can confirm the account identity. Never includes email
/// addresses in returned errors.
pub(crate) async fn verify_token_email(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    gmail_api_base_url: &str,
    people_api_base_url: &str,
    calendar_api_base_url: &str,
    tokens: &OAuthTokens,
    expected_email: &str,
) -> Result<()> {
    let expected = expected_email.trim();
    if expected.is_empty() {
        return Err(HearthError::Config(
            "Expected account email is required to verify Google account authorization".to_string(),
        ));
    }

    let different_account_err = || HearthError::Provider {
        provider: PEOPLE_PROVIDER_ID.to_string(),
        message: DIFFERENT_ACCOUNT_ERROR_MESSAGE.to_string(),
    };

    if token_has_scope(tokens, GMAIL_MODIFY_SCOPE) {
        if let Some(email) = fetch_gmail_profile_email_with_token(
            http,
            sink,
            gmail_api_base_url,
            &tokens.access_token,
        )
        .await?
        {
            if email.eq_ignore_ascii_case(expected) {
                return Ok(());
            }
            return Err(different_account_err());
        }
    }

    if token_has_scope(tokens, GOOGLE_PEOPLE_CONTACTS_SCOPE) {
        let emails = fetch_people_me_emails_with_token(
            http,
            sink,
            people_api_base_url,
            &tokens.access_token,
        )
        .await?;
        if !emails.is_empty() {
            if emails.iter().any(|e| e.eq_ignore_ascii_case(expected)) {
                return Ok(());
            }
            return Err(different_account_err());
        }
    }

    if token_has_scope(tokens, GOOGLE_CALENDAR_LIST_READONLY_SCOPE) {
        if let Some(email) = fetch_calendar_primary_email_with_token(
            http,
            sink,
            calendar_api_base_url,
            &tokens.access_token,
        )
        .await?
        {
            if email.eq_ignore_ascii_case(expected) {
                return Ok(());
            }
            return Err(different_account_err());
        }
    }

    Err(HearthError::Provider {
        provider: PEOPLE_PROVIDER_ID.to_string(),
        message: "Could not verify the signed-in Google account. Try again and select the matching Google account."
            .to_string(),
    })
}

#[allow(clippy::too_many_arguments)]
async fn refresh_people_token_serialized(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    oauth_token_url: &str,
    oauth_client: &GmailOAuthClient,
    token_key: &str,
    refresh_lock: Option<&tokio::sync::Mutex<()>>,
    failed_token: Option<&str>,
) -> Result<OAuthTokens> {
    let _guard = match refresh_lock {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };

    let latest = load_tokens_at_key(secrets, token_key)?;
    if latest.is_legacy_byo() {
        return Err(HearthError::AuthDeadToken {
            provider: PEOPLE_PROVIDER_ID.to_string(),
            reason: LEGACY_BYO_RECONNECT_MESSAGE.to_string(),
        });
    }
    if let Some(old) = failed_token {
        if latest.access_token != old {
            return Ok(latest);
        }
    } else {
        let still_valid = latest
            .expires_at
            .is_none_or(|exp| exp > Utc::now() + ChronoDuration::seconds(60));
        if still_valid && !latest.access_token.trim().is_empty() {
            return Ok(latest);
        }
    }

    refresh_access_token_at_key(
        http,
        sink,
        secrets,
        PEOPLE_PROVIDER_ID,
        oauth_token_url,
        &oauth_client.client_id,
        oauth_client.client_secret.as_deref(),
        token_key,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn authed_people_get(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    oauth_token_url: &str,
    oauth_client: &GmailOAuthClient,
    token_key: &str,
    url: &str,
    refresh_lock: Option<&tokio::sync::Mutex<()>>,
) -> Result<HttpResponse> {
    let mut tokens = load_tokens_at_key(secrets, token_key)?;
    if tokens.is_legacy_byo() {
        return Err(HearthError::AuthDeadToken {
            provider: PEOPLE_PROVIDER_ID.to_string(),
            reason: LEGACY_BYO_RECONNECT_MESSAGE.to_string(),
        });
    }

    let needs_refresh = tokens
        .expires_at
        .is_some_and(|exp| exp <= Utc::now() + ChronoDuration::seconds(60));
    if needs_refresh && tokens.refresh_token.is_some() {
        tokens = refresh_people_token_serialized(
            http,
            sink,
            secrets,
            oauth_token_url,
            oauth_client,
            token_key,
            refresh_lock,
            None,
        )
        .await?;
    }

    let mut resp = execute_logged_request(
        http,
        sink,
        LoggedRequest {
            provider_id: PEOPLE_PROVIDER_ID,
            purpose: NetworkLogPurpose::ExternalApproved,
            method: Method::GET,
            url,
            bearer_token: Some(&tokens.access_token),
            content_type: None,
            body: None,
            retry_attempt: None,
        },
    )
    .await?;

    if resp.status == 401 && tokens.refresh_token.is_some() {
        let failed = tokens.access_token.clone();
        tokens = refresh_people_token_serialized(
            http,
            sink,
            secrets,
            oauth_token_url,
            oauth_client,
            token_key,
            refresh_lock,
            Some(&failed),
        )
        .await?;
        resp = execute_logged_request(
            http,
            sink,
            LoggedRequest {
                provider_id: PEOPLE_PROVIDER_ID,
                purpose: NetworkLogPurpose::ExternalApproved,
                method: Method::GET,
                url,
                bearer_token: Some(&tokens.access_token),
                content_type: None,
                body: None,
                retry_attempt: None,
            },
        )
        .await?;
    }

    Ok(resp)
}

/// Fetches saved contacts (`people.connections.list`) for an official Google OAuth account,
/// returning names and emails only.
///
/// Only fetches saved Google Contacts when `contacts.readonly` is explicitly granted; never calls
/// the Google Other Contacts API even if a legacy token carries broader grants.
#[cfg_attr(not(test), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_people_contacts(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    people_api_base_url: &str,
    oauth_token_url: &str,
    oauth_client: &GmailOAuthClient,
    account_id: &str,
) -> Result<Vec<OptionalContactCard>> {
    fetch_people_contacts_with_lock(
        http,
        sink,
        secrets,
        people_api_base_url,
        oauth_token_url,
        oauth_client,
        account_id,
        None,
    )
    .await
}

/// Same as [`fetch_people_contacts`], serializing OAuth token refreshes through `refresh_lock`
/// so concurrent mail/calendar/contacts requests on the main Gmail token key never race.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_people_contacts_with_lock(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    people_api_base_url: &str,
    oauth_token_url: &str,
    oauth_client: &GmailOAuthClient,
    account_id: &str,
    refresh_lock: Option<&tokio::sync::Mutex<()>>,
) -> Result<Vec<OptionalContactCard>> {
    let (token_key, tokens) = resolve_people_token_key(secrets, account_id).ok_or_else(|| {
        HearthError::Config(
            "Google contacts permission is not authorized for this account".to_string(),
        )
    })?;

    let scope_status = GooglePeopleScopeStatus::from_tokens(&tokens);
    if !scope_status.saved_contacts {
        return Err(HearthError::Config(
            "Google contacts permissions were not granted".to_string(),
        ));
    }

    let mut all_cards: Vec<OptionalContactCard> = Vec::new();

    let mut page_token: Option<String> = None;
    let mut seen_tokens: HashSet<String> = HashSet::new();
    for _ in 0..MAX_PEOPLE_PAGES {
        let mut url = people_endpoint_url(people_api_base_url, "/v1/people/me/connections")?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("personFields", "names,emailAddresses");
            pairs.append_pair("pageSize", &PEOPLE_PAGE_SIZE.to_string());
            if let Some(tok) = page_token.as_deref() {
                pairs.append_pair("pageToken", tok);
            }
        }
        let resp = authed_people_get(
            http,
            sink,
            secrets,
            oauth_token_url,
            oauth_client,
            &token_key,
            url.as_str(),
            refresh_lock,
        )
        .await?;
        if !(200..300).contains(&resp.status) {
            return Err(people_api_error(resp.status));
        }
        let parsed: PeopleConnectionsResponse =
            serde_json::from_slice(&resp.body).map_err(|_| {
                HearthError::Serialization("invalid Google People connections response".to_string())
            })?;
        all_cards.extend(people_to_contact_cards(parsed.connections));

        page_token = parsed
            .next_page_token
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        match page_token.as_deref() {
            Some(tok) if seen_tokens.insert(tok.to_string()) => continue,
            _ => break,
        }
    }

    Ok(all_cards)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client_config::LegacyOAuthClientKind;
    use crate::network::InMemoryNetworkLogSink;
    use crate::oauth::save_tokens_at_key;
    use hearth_core::InMemorySecretStore;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;

    const FAKE_ID: &str = "000000000000-syntheticpeople.apps.googleusercontent.com";

    #[test]
    fn parses_primary_name_and_multi_address_cards_only() {
        let json = r#"{
            "connections": [
                {
                    "resourceName": "people/c1",
                    "names": [
                        { "displayName": "Secondary Alias" },
                        { "displayName": "Ada Lovelace", "metadata": { "primary": true } }
                    ],
                    "emailAddresses": [
                        { "value": "ada@example.com" },
                        { "value": "ADA@example.com" },
                        { "value": "ada.work@example.com" }
                    ],
                    "phoneNumbers": [{ "value": "+1-555-0100" }]
                },
                {
                    "resourceName": "people/c2",
                    "names": [{ "displayName": "No Email Person" }]
                }
            ]
        }"#;
        let parsed: PeopleConnectionsResponse = serde_json::from_str(json).unwrap();
        let cards = people_to_contact_cards(parsed.connections);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].display_name.as_deref(), Some("Ada Lovelace"));
        assert_eq!(
            cards[0].emails,
            vec!["ada@example.com", "ada.work@example.com"]
        );
    }

    #[tokio::test]
    async fn fetches_paginated_connections_only_and_logs_no_emails() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                assert!(
                    first_line.contains("/v1/people/me/connections"),
                    "must only request saved contacts connections endpoint, got: {first_line}"
                );

                let body = if !first_line.contains("pageToken=p2") {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Grace Hopper", "metadata": { "primary": true } }],
                            "emailAddresses": [
                                { "value": "grace@example.com" },
                                { "value": "grace.alt@example.com" }
                            ]
                        }],
                        "nextPageToken": "p2"
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Linus Example" }],
                            "emailAddresses": [{ "value": "linus@example.com" }]
                        }]
                    })
                    .to_string()
                };

                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let secrets = Arc::new(InMemorySecretStore::new());
        let sink = Arc::new(InMemoryNetworkLogSink::new());
        let tokens = OAuthTokens {
            access_token: "synthetic-people-token".to_string(),
            refresh_token: Some("synthetic-people-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()),
            expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &people_token_secret_key("acc-official-1"),
            &tokens,
        )
        .unwrap();

        let client = reqwest::Client::new();
        let official = GmailOAuthClient {
            client_id: FAKE_ID.to_string(),
            client_secret: Some("synthetic-secret".to_string()),
        };
        let base = format!("http://{addr}");
        let cards = fetch_people_contacts(
            &client,
            sink.as_ref(),
            secrets.as_ref(),
            &base,
            &format!("{base}/token"),
            &official,
            "acc-official-1",
        )
        .await
        .unwrap();

        let _ = server.join();
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0].display_name.as_deref(), Some("Grace Hopper"));
        assert_eq!(
            cards[0].emails,
            vec!["grace@example.com", "grace.alt@example.com"]
        );
        assert_eq!(cards[1].emails, vec!["linus@example.com"]);

        // Privacy check: network_log records ONLY host, path, status, bytes — never emails or query params.
        let logs = sink.entries();
        assert_eq!(logs.len(), 2);
        for entry in &logs {
            assert_eq!(entry.purpose, NetworkLogPurpose::ExternalApproved);
            assert_eq!(entry.status_code, Some(200));
            assert!(entry.bytes_received > 0);
            assert!(
                !entry.path.contains('?'),
                "query string leaked into path: {}",
                entry.path
            );
            let serialized = serde_json::to_string(entry).unwrap();
            assert!(!serialized.contains("example.com"));
            assert!(!serialized.contains("grace"));
            assert!(!serialized.contains("synthetic-people-token"));
        }
        assert!(logs.iter().all(|e| e.path == "/v1/people/me/connections"));
    }

    #[tokio::test]
    async fn fetches_and_refreshes_for_builtin_hearth_oauth_tokens() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        const HEARTH_ID: &str = "111111111111-synthetichearth.apps.googleusercontent.com";
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");

                let body = if first_line.starts_with("POST /token") {
                    assert!(req.contains(HEARTH_ID));
                    assert!(req.contains("SYNTHETIC-hearth-secret"));
                    assert!(req.contains("synthetic-hearth-refresh"));
                    serde_json::json!({
                        "access_token": "synthetic-hearth-refreshed-access",
                        "expires_in": 3600,
                        "token_type": "Bearer"
                    })
                    .to_string()
                } else {
                    assert!(first_line.contains("/v1/people/me/connections"));
                    assert!(req.contains("Bearer synthetic-hearth-refreshed-access"));
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Hearth Saved" }],
                            "emailAddresses": [{ "value": "saved@example.com" }]
                        }]
                    })
                    .to_string()
                };

                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let secrets = Arc::new(InMemorySecretStore::new());
        let sink = Arc::new(InMemoryNetworkLogSink::new());
        let expired_hearth_tokens = OAuthTokens {
            access_token: "synthetic-hearth-expired".to_string(),
            refresh_token: Some("synthetic-hearth-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(format!(
                "{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}"
            )),
            expires_at: Some(Utc::now() - ChronoDuration::minutes(5)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &token_secret_key("acc-hearth-1"),
            &expired_hearth_tokens,
        )
        .unwrap();

        let client = reqwest::Client::new();
        let hearth = GmailOAuthClient {
            client_id: HEARTH_ID.to_string(),
            client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
        };
        let base = format!("http://{addr}");
        let cards = fetch_people_contacts(
            &client,
            sink.as_ref(),
            secrets.as_ref(),
            &base,
            &format!("{base}/token"),
            &hearth,
            "acc-hearth-1",
        )
        .await
        .unwrap();

        let _ = server.join();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].emails, vec!["saved@example.com"]);

        // Refreshed token keeps client_kind == Hearth and scopes.
        let updated =
            load_tokens_at_key(secrets.as_ref(), &token_secret_key("acc-hearth-1")).unwrap();
        assert_eq!(updated.client_kind, LegacyOAuthClientKind::Hearth);
        assert_eq!(updated.access_token, "synthetic-hearth-refreshed-access");
        assert!(GooglePeopleScopeStatus::from_tokens(&updated).all_granted());
    }

    #[tokio::test]
    async fn missing_or_empty_legacy_scope_is_treated_as_not_granted() {
        let secrets = Arc::new(InMemorySecretStore::new());
        let sink = Arc::new(InMemoryNetworkLogSink::new());

        for (account_id, scope) in [
            ("acc-none", None),
            ("acc-empty", Some(String::new())),
            ("acc-spaces", Some("   \t  ".to_string())),
        ] {
            let legacy_tokens = OAuthTokens {
                access_token: "synthetic-legacy-token".to_string(),
                refresh_token: Some("synthetic-legacy-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope,
                expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
                client_kind: LegacyOAuthClientKind::Hearth,
            };
            save_tokens_at_key(
                secrets.as_ref(),
                &people_token_secret_key(account_id),
                &legacy_tokens,
            )
            .unwrap();
            save_tokens_at_key(
                secrets.as_ref(),
                &token_secret_key(account_id),
                &legacy_tokens,
            )
            .unwrap();

            let status = people_scope_status_for_account(secrets.as_ref(), account_id);
            assert!(!status.saved_contacts);
            assert!(!status.any_granted());
            assert!(resolve_people_token_key(secrets.as_ref(), account_id).is_none());

            let client = reqwest::Client::new();
            let oauth_client = GmailOAuthClient {
                client_id: FAKE_ID.to_string(),
                client_secret: None,
            };
            let err = fetch_people_contacts(
                &client,
                sink.as_ref(),
                secrets.as_ref(),
                "http://127.0.0.1:1",
                "http://127.0.0.1:1/token",
                &oauth_client,
                account_id,
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("not authorized"), "{err}");
        }
        assert!(sink.entries().is_empty());
    }

    #[tokio::test]
    async fn legacy_other_contacts_grant_never_triggers_other_contacts_api_requests() {
        // 1. Legacy token holding both contacts.readonly and legacy contacts.other.readonly:
        //    fetches ONLY /v1/people/me/connections and NEVER calls /v1/otherContacts.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 8192];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let first_line = req.lines().next().unwrap_or("");
            assert!(
                first_line.contains("/v1/people/me/connections"),
                "legacy token must only fetch saved contacts connections, got: {first_line}"
            );
            let body = serde_json::json!({
                "connections": [{
                    "names": [{ "displayName": "Saved Only" }],
                    "emailAddresses": [{ "value": "saved.only@example.com" }]
                }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let secrets = Arc::new(InMemorySecretStore::new());
        let sink = Arc::new(InMemoryNetworkLogSink::new());
        let legacy_broad_scope = format!(
            "{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE} https://www.googleapis.com/auth/contacts.other.readonly"
        );
        let legacy_tokens = OAuthTokens {
            access_token: "synthetic-legacy-broad".to_string(),
            refresh_token: Some("synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(legacy_broad_scope),
            expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &token_secret_key("acc-legacy-broad"),
            &legacy_tokens,
        )
        .unwrap();

        let status = people_scope_status_for_account(secrets.as_ref(), "acc-legacy-broad");
        assert!(status.saved_contacts);
        assert!(status.any_granted());

        let base = format!("http://{addr}");
        let oauth_client = GmailOAuthClient {
            client_id: FAKE_ID.to_string(),
            client_secret: None,
        };
        let cards = fetch_people_contacts(
            &reqwest::Client::new(),
            sink.as_ref(),
            secrets.as_ref(),
            &base,
            &format!("{base}/token"),
            &oauth_client,
            "acc-legacy-broad",
        )
        .await
        .unwrap();
        let _ = server.join();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].emails, vec!["saved.only@example.com"]);
        assert_eq!(sink.entries().len(), 1);
        assert_eq!(sink.entries()[0].path, "/v1/people/me/connections");

        // 2. Legacy token with ONLY contacts.other.readonly is treated as unauthorized (zero network calls).
        let sink2 = Arc::new(InMemoryNetworkLogSink::new());
        let legacy_other_only = OAuthTokens {
            access_token: "synthetic-legacy-other-only".to_string(),
            refresh_token: Some("synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/contacts.other.readonly".to_string()),
            expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &people_token_secret_key("acc-legacy-other-only"),
            &legacy_other_only,
        )
        .unwrap();

        let status2 = people_scope_status_for_account(secrets.as_ref(), "acc-legacy-other-only");
        assert!(!status2.saved_contacts);
        assert!(!status2.any_granted());

        let err = fetch_people_contacts(
            &reqwest::Client::new(),
            sink2.as_ref(),
            secrets.as_ref(),
            "http://127.0.0.1:1",
            "http://127.0.0.1:1/token",
            &oauth_client,
            "acc-legacy-other-only",
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("not authorized"), "{err}");
        assert!(sink2.entries().is_empty());
    }

    #[test]
    fn people_api_error_wording_never_mentions_google_cloud_project() {
        let err_403 = people_api_error(403).to_string();
        assert!(err_403.contains("403"), "{err_403}");
        assert!(
            !err_403.contains("Google Cloud"),
            "403 must not mention Google Cloud project: {err_403}"
        );

        let err_429 = people_api_error(429).to_string();
        assert!(err_429.contains("429"), "{err_429}");

        let err_503 = people_api_error(503).to_string();
        assert!(err_503.contains("503"), "{err_503}");
    }

    #[test]
    fn legacy_byo_people_tokens_are_ignored_as_unauthorized() {
        let secrets = InMemorySecretStore::new();
        let legacy = OAuthTokens {
            access_token: "old".to_string(),
            refresh_token: Some("old-r".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()),
            expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
            client_kind: LegacyOAuthClientKind::BringYourOwn,
        };
        save_tokens_at_key(&secrets, &people_token_secret_key("acc-old"), &legacy).unwrap();
        assert!(resolve_people_token_key(&secrets, "acc-old").is_none());
        assert!(!people_scope_status_for_account(&secrets, "acc-old").any_granted());
    }
}
