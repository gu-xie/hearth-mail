//! Optional Google People API client for bring-your-own (BYO) Google OAuth accounts.
//!
//! Privacy invariants:
//! - Requests ONLY `names` and `emailAddresses` (`personFields` / `readMask`).
//! - Uses isolated `hearth.gmail.<account_id>.people_tokens` storage so existing Gmail mail
//!   tokens are never overwritten, revoked, or forced to re-sign-in.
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

use crate::client_config::{GmailOAuthClient, GmailOAuthClientKind};
use crate::network::{execute_logged_request, HttpResponse, LoggedRequest, NetworkLogSink};
use crate::oauth::{
    load_tokens_at_key, people_token_secret_key, refresh_access_token_at_key, token_has_scope,
    token_secret_key, OAuthTokens, GOOGLE_PEOPLE_CONTACTS_SCOPE,
    GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
};

pub const DEFAULT_GOOGLE_PEOPLE_API_BASE_URL: &str = "https://people.googleapis.com";
const PEOPLE_PROVIDER_ID: &str = "google_people";
const PEOPLE_PAGE_SIZE: usize = 1000;
const MAX_PEOPLE_PAGES: usize = 50;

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
struct OtherContactsResponse {
    #[serde(default)]
    other_contacts: Vec<PeoplePerson>,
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
/// resources (`connections` or `otherContacts`).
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

/// Resolves which `SecretStore` key holds Google People-authorized BYO tokens for `account_id`.
///
/// Prefers the isolated `people_token_secret_key`; falls back to `token_secret_key` only if the
/// main BYO Gmail token already includes at least one People contacts scope.
pub(crate) fn resolve_people_token_key(
    secrets: &dyn SecretStore,
    account_id: &str,
) -> Option<(String, OAuthTokens)> {
    let dedicated_key = people_token_secret_key(account_id);
    if let Ok(tokens) = load_tokens_at_key(secrets, &dedicated_key) {
        if tokens.client_kind == GmailOAuthClientKind::BringYourOwn {
            return Some((dedicated_key, tokens));
        }
    }

    let main_key = token_secret_key(account_id);
    if let Ok(tokens) = load_tokens_at_key(secrets, &main_key) {
        if tokens.client_kind == GmailOAuthClientKind::BringYourOwn
            && (token_has_scope(&tokens, GOOGLE_PEOPLE_CONTACTS_SCOPE)
                || token_has_scope(&tokens, GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE))
        {
            return Some((main_key, tokens));
        }
    }

    None
}

fn people_endpoint_url(base_url: &str, path: &str) -> Result<Url> {
    let base = base_url.trim_end_matches('/');
    let full = format!("{base}{path}");
    Url::parse(&full).map_err(|_| HearthError::InvalidUrl("invalid Google People API URL".into()))
}

fn people_api_error(status: u16) -> HearthError {
    let message = match status {
        401 => "Google People authorization expired. Toggle Google People off and back on to reconnect."
            .to_string(),
        403 => "Google People API returned HTTP 403. Ensure the People API is enabled in your Google Cloud project and that contacts permission was granted."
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

#[allow(clippy::too_many_arguments)]
async fn authed_people_get(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    oauth_token_url: &str,
    byo_client: &GmailOAuthClient,
    token_key: &str,
    url: &str,
) -> Result<HttpResponse> {
    let mut tokens = load_tokens_at_key(secrets, token_key)?;
    if tokens.client_kind != GmailOAuthClientKind::BringYourOwn {
        return Err(HearthError::Config(
            "Google People is only supported for bring-your-own Google OAuth accounts".to_string(),
        ));
    }

    let needs_refresh = tokens
        .expires_at
        .is_some_and(|exp| exp <= Utc::now() + ChronoDuration::seconds(60));
    if needs_refresh && tokens.refresh_token.is_some() {
        tokens = refresh_access_token_at_key(
            http,
            sink,
            secrets,
            PEOPLE_PROVIDER_ID,
            oauth_token_url,
            &byo_client.client_id,
            byo_client.client_secret.as_deref(),
            token_key,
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
        tokens = refresh_access_token_at_key(
            http,
            sink,
            secrets,
            PEOPLE_PROVIDER_ID,
            oauth_token_url,
            &byo_client.client_id,
            byo_client.client_secret.as_deref(),
            token_key,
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

/// Fetches saved contacts (`people.connections.list`) and other contacts (`otherContacts.list`)
/// for a bring-your-own Google account, returning names and emails only.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_people_contacts(
    http: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    secrets: &dyn SecretStore,
    people_api_base_url: &str,
    oauth_token_url: &str,
    byo_client: &GmailOAuthClient,
    account_id: &str,
) -> Result<Vec<OptionalContactCard>> {
    let (token_key, tokens) = resolve_people_token_key(secrets, account_id).ok_or_else(|| {
        HearthError::Config(
            "Google People permission is not authorized for this account".to_string(),
        )
    })?;

    let (allow_connections, allow_other) = match tokens.scope.as_deref() {
        Some(scope_str) if !scope_str.trim().is_empty() => (
            token_has_scope(&tokens, GOOGLE_PEOPLE_CONTACTS_SCOPE),
            token_has_scope(&tokens, GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE),
        ),
        _ => (true, true),
    };

    if !allow_connections && !allow_other {
        return Err(HearthError::Config(
            "Google People contacts permissions were not granted".to_string(),
        ));
    }

    let mut all_cards: Vec<OptionalContactCard> = Vec::new();

    if allow_connections {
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
                byo_client,
                &token_key,
                url.as_str(),
            )
            .await?;
            if !(200..300).contains(&resp.status) {
                return Err(people_api_error(resp.status));
            }
            let parsed: PeopleConnectionsResponse =
                serde_json::from_slice(&resp.body).map_err(|_| {
                    HearthError::Serialization(
                        "invalid Google People connections response".to_string(),
                    )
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
    }

    if allow_other {
        let mut page_token: Option<String> = None;
        let mut seen_tokens: HashSet<String> = HashSet::new();
        for _ in 0..MAX_PEOPLE_PAGES {
            let mut url = people_endpoint_url(people_api_base_url, "/v1/otherContacts")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("readMask", "names,emailAddresses");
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
                byo_client,
                &token_key,
                url.as_str(),
            )
            .await?;
            if !(200..300).contains(&resp.status) {
                return Err(people_api_error(resp.status));
            }
            let parsed: OtherContactsResponse =
                serde_json::from_slice(&resp.body).map_err(|_| {
                    HearthError::Serialization(
                        "invalid Google People otherContacts response".to_string(),
                    )
                })?;
            all_cards.extend(people_to_contact_cards(parsed.other_contacts));

            page_token = parsed
                .next_page_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            match page_token.as_deref() {
                Some(tok) if seen_tokens.insert(tok.to_string()) => continue,
                _ => break,
            }
        }
    }

    Ok(all_cards)
}

#[cfg(test)]
mod tests {
    use super::*;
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
    async fn fetches_paginated_connections_and_other_contacts_and_logs_no_emails() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");

                let body = if first_line.contains("/v1/people/me/connections")
                    && !first_line.contains("pageToken=p2")
                {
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
                } else if first_line.contains("/v1/people/me/connections") {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Linus Example" }],
                            "emailAddresses": [{ "value": "linus@example.com" }]
                        }]
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "otherContacts": [{
                            "names": [{ "displayName": "Nora Other" }],
                            "emailAddresses": [{ "value": "nora.other@example.com" }]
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
            scope: Some(format!(
                "{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}"
            )),
            expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
            client_kind: GmailOAuthClientKind::BringYourOwn,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &people_token_secret_key("acc-byo-1"),
            &tokens,
        )
        .unwrap();

        let client = reqwest::Client::new();
        let byo = GmailOAuthClient {
            client_id: FAKE_ID.to_string(),
            client_secret: Some("synthetic-secret".to_string()),
            project_id: None,
        };
        let base = format!("http://{addr}");
        let cards = fetch_people_contacts(
            &client,
            sink.as_ref(),
            secrets.as_ref(),
            &base,
            &format!("{base}/token"),
            &byo,
            "acc-byo-1",
        )
        .await
        .unwrap();

        let _ = server.join();
        assert_eq!(cards.len(), 3);
        assert_eq!(cards[0].display_name.as_deref(), Some("Grace Hopper"));
        assert_eq!(
            cards[0].emails,
            vec!["grace@example.com", "grace.alt@example.com"]
        );
        assert_eq!(cards[1].emails, vec!["linus@example.com"]);
        assert_eq!(cards[2].emails, vec!["nora.other@example.com"]);

        // Privacy check: network_log records ONLY host, path, status, bytes — never emails or query params.
        let logs = sink.entries();
        assert_eq!(logs.len(), 3);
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
            assert!(!serialized.contains("nora"));
            assert!(!serialized.contains("synthetic-people-token"));
        }
        assert!(logs.iter().any(|e| e.path == "/v1/people/me/connections"));
        assert!(logs.iter().any(|e| e.path == "/v1/otherContacts"));
    }

    #[tokio::test]
    async fn refuses_hearth_oauth_tokens_and_never_touches_main_gmail_tokens() {
        let secrets = Arc::new(InMemorySecretStore::new());
        let sink = Arc::new(InMemoryNetworkLogSink::new());
        let hearth_tokens = OAuthTokens {
            access_token: "synthetic-hearth-token".to_string(),
            refresh_token: Some("synthetic-hearth-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(format!(
                "{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}"
            )),
            expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
            client_kind: GmailOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &token_secret_key("acc-hearth-1"),
            &hearth_tokens,
        )
        .unwrap();

        let client = reqwest::Client::new();
        let byo = GmailOAuthClient {
            client_id: FAKE_ID.to_string(),
            client_secret: None,
            project_id: None,
        };
        let err = fetch_people_contacts(
            &client,
            sink.as_ref(),
            secrets.as_ref(),
            "http://127.0.0.1:1",
            "http://127.0.0.1:1/token",
            &byo,
            "acc-hearth-1",
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("not authorized"));
        assert!(sink.entries().is_empty());
    }
}
