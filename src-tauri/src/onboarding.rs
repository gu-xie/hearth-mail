//! First-run onboarding support: finishing an official Gmail sign-in, migrating legacy BYO
//! Google OAuth accounts, and opening allow-listed setup pages in the user's browser.

use std::time::Duration;

use chrono::Utc;
use hearth_core::{Account, Database, HearthError, MailProviderKind, SecretStore};
use hearth_mail_gmail::oauth::{
    load_tokens, load_tokens_at_key, people_token_secret_key, save_tokens, save_tokens_at_key,
    token_has_gmail_modify_scope, token_people_scope_status, GooglePeopleScopeStatus, OAuthTokens,
};
use hearth_mail_gmail::{
    delete_legacy_oauth_client, token_secret_key, GmailOAuthClientStatus, GmailProvider,
    DIFFERENT_ACCOUNT_ERROR_MESSAGE, LEGACY_BYO_RECONNECT_MESSAGE,
};
use tauri::State;
use url::Url;

use crate::state::AppState;
use crate::storage;

/// Hosts the app may open in the user's browser: provider app-password setup pages, Google
/// sign-in, Workspace admin/support docs linked from onboarding, and Hearth Mail's own site
/// (privacy policy). Opening a page is not an app network call.
pub const EXTERNAL_URL_ALLOWLIST: &[&str] = &[
    "accounts.google.com",
    "myaccount.google.com",
    "developers.google.com",
    "support.google.com",
    "admin.google.com",
    "knowledge.workspace.google.com",
    "account.apple.com",
    "appleid.apple.com",
    "support.apple.com",
    "app.fastmail.com",
    "www.fastmail.help",
    "login.yahoo.com",
    "help.yahoo.com",
    "hearthmail.app",
];

/// Path prefix on `github.com` allowed by [`open_external_url`]: only Hearth Mail's own
/// releases pages (never bare `github.com`, other repos, or other paths).
pub const GITHUB_RELEASES_URL_PREFIX: &str = "/gu-xie/hearth-mail/releases";

fn is_allowed_github_releases_url(url: &Url) -> bool {
    if url.host_str() != Some("github.com") {
        return false;
    }
    let path = url.path();
    let matches_prefix = path == GITHUB_RELEASES_URL_PREFIX
        || path.starts_with("/gu-xie/hearth-mail/releases/");
    if !matches_prefix {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    !lower.contains("%2e")
        && !lower.contains("%2f")
        && !lower.contains("%5c")
        && !path.contains('\\')
}

/// `https` URLs on [`EXTERNAL_URL_ALLOWLIST`] or Hearth Mail's GitHub Releases pages only,
/// with no embedded credentials or custom port.
pub fn is_allowed_external_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw.trim()) else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && (url
            .host_str()
            .is_some_and(|h| EXTERNAL_URL_ALLOWLIST.contains(&h))
            || is_allowed_github_releases_url(&url))
}

/// Links clicked inside a rendered email: only `http(s)` and `mailto`, never `file:`,
/// `javascript:`, custom app schemes or URLs with embedded credentials. Returns the normalized
/// URL to hand to the system browser.
pub fn email_link_target(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    match url.scheme() {
        "http" | "https" => {
            if !url.username().is_empty() || url.password().is_some() || url.host_str().is_none() {
                return None;
            }
        }
        "mailto" => {}
        _ => return None,
    }
    Some(url.to_string())
}

pub fn gmail_client_status(state: &AppState) -> GmailOAuthClientStatus {
    state.gmail_provider.oauth_client_status()
}

/// Deletes the legacy `hearth.gmail.oauth_client` secret from `SecretStore` once no Gmail account
/// remains on legacy bring-your-own (BYO) OAuth tokens.
pub fn cleanup_legacy_oauth_client_if_unused(db: &Database, secrets: &dyn SecretStore) {
    let Ok(accounts) = db.list_accounts() else {
        return;
    };
    let has_legacy_byo = accounts
        .iter()
        .filter(|a| a.provider == MailProviderKind::Gmail)
        .any(|a| load_tokens(secrets, &a.id).is_ok_and(|t| t.is_legacy_byo()));
    if !has_legacy_byo {
        let _ = delete_legacy_oauth_client(secrets);
    }
}

/// Safe, idempotent migration for existing installations upgrading from BYO Google OAuth:
/// - Existing official Hearth OAuth accounts are left completely untouched.
/// - Existing legacy BYO OAuth accounts keep all local mail, drafts, contacts, calendars, and
///   settings intact, and are marked `reconnect_required` with [`LEGACY_BYO_RECONNECT_MESSAGE`]
///   so background sync never attempts to refresh BYO tokens with the official client.
/// - Once no legacy BYO accounts remain, the obsolete `hearth.gmail.oauth_client` entry is
///   deleted from `SecretStore`.
pub fn migrate_legacy_byo_oauth_accounts(db: &Database, secrets: &dyn SecretStore) {
    let Ok(accounts) = db.list_accounts() else {
        return;
    };
    let now = Utc::now();
    let mut legacy_count = 0usize;
    for account in accounts
        .into_iter()
        .filter(|a| a.provider == MailProviderKind::Gmail)
    {
        if load_tokens(secrets, &account.id).is_ok_and(|t| t.is_legacy_byo()) {
            legacy_count += 1;
            let already_marked = db
                .get_account_reconnect_state(&account.id)
                .ok()
                .flatten()
                .is_some_and(|(required, _)| required);
            if !already_marked {
                let _ = db.mark_account_reconnect_required(
                    &account.id,
                    LEGACY_BYO_RECONNECT_MESSAGE,
                    now,
                );
            }
        }
    }
    if legacy_count == 0 {
        let _ = delete_legacy_oauth_client(secrets);
    }
}

/// Waits before each retry of the `users/me/profile` lookup after sign-in.
pub const PROFILE_RETRY_DELAYS: [Duration; 2] =
    [Duration::from_millis(400), Duration::from_millis(1200)];

/// Reads the mailbox address, retrying after each delay. Returns the last error (or a "no
/// address" error) when every attempt fails.
async fn fetch_email_with_retry(
    gmail: &GmailProvider,
    account: &Account,
    delays: &[Duration],
) -> hearth_core::Result<String> {
    let mut last_err = None;
    for attempt in 0..=delays.len() {
        if attempt > 0 {
            tokio::time::sleep(delays[attempt - 1]).await;
        }
        match gmail.fetch_account_email(account).await {
            Ok(Some(addr)) => return Ok(addr),
            Ok(None) => {
                last_err = Some(HearthError::Provider {
                    provider: "gmail".to_string(),
                    message: "Gmail did not return the mailbox address".to_string(),
                })
            }
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| HearthError::NotFound("Gmail mailbox address".to_string())))
}

/// Finishes an official Gmail sign-in: exchanges the code, reads the mailbox address, and stores
/// the account. Signing in again with an address that is already connected refreshes that
/// account's Keychain tokens instead of adding a duplicate.
pub async fn finish_gmail_login(
    gmail: &GmailProvider,
    db: &Database,
    secrets: &dyn SecretStore,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> hearth_core::Result<Account> {
    finish_gmail_login_for_account(gmail, db, secrets, code, code_verifier, redirect_uri, None)
        .await
}

/// Same as [`finish_gmail_login`], optionally enforcing that the authenticated mailbox matches
/// `expected_email` (case-insensitive) for in-place Reconnect and legacy BYO migration.
pub async fn finish_gmail_login_for_account(
    gmail: &GmailProvider,
    db: &Database,
    secrets: &dyn SecretStore,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    expected_email: Option<&str>,
) -> hearth_core::Result<Account> {
    finish_gmail_login_with_retry_and_expected(
        gmail,
        db,
        secrets,
        code,
        code_verifier,
        redirect_uri,
        expected_email,
        &PROFILE_RETRY_DELAYS,
    )
    .await
}

pub async fn finish_gmail_login_with_retry(
    gmail: &GmailProvider,
    db: &Database,
    secrets: &dyn SecretStore,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    retry_delays: &[Duration],
) -> hearth_core::Result<Account> {
    finish_gmail_login_with_retry_and_expected(
        gmail,
        db,
        secrets,
        code,
        code_verifier,
        redirect_uri,
        None,
        retry_delays,
    )
    .await
}

fn is_usable_contacts_token(tokens: &OAuthTokens) -> bool {
    let scopes = token_people_scope_status(tokens);
    if !scopes.any_granted() {
        return false;
    }
    let has_refresh = tokens
        .refresh_token
        .as_deref()
        .is_some_and(|r| !r.trim().is_empty());
    let has_unexpired_access = !tokens.access_token.trim().is_empty()
        && tokens.expires_at.is_none_or(|exp| exp > Utc::now());
    has_refresh || has_unexpired_access
}

fn scopes_cover(new_scopes: GooglePeopleScopeStatus, old_scopes: GooglePeopleScopeStatus) -> bool {
    (!old_scopes.saved_contacts || new_scopes.saved_contacts)
        && (!old_scopes.other_contacts || new_scopes.other_contacts)
}

/// Preserves valid *official* Google contacts authorization across a same-address Gmail reconnect
/// when the new main OAuth grant lacks contacts scopes that an existing isolated People token or
/// the previous main token held. Never preserves legacy BYO tokens.
fn preserve_contacts_tokens_on_reconnect(
    db: &Database,
    secrets: &dyn SecretStore,
    account_id: &str,
    new_tokens: &OAuthTokens,
) {
    let new_scopes = token_people_scope_status(new_tokens);
    let people_key = people_token_secret_key(account_id);

    if let Ok(people_tokens) = load_tokens_at_key(secrets, &people_key) {
        if people_tokens.is_official() && is_usable_contacts_token(&people_tokens) {
            let people_scopes = token_people_scope_status(&people_tokens);
            if new_scopes.any_granted() && scopes_cover(new_scopes, people_scopes) {
                let _ = secrets.delete_secret(&people_key);
            }
            return;
        }
    }

    if crate::contact_sources::is_google_people_explicitly_disabled(db, account_id) {
        return;
    }

    if let Ok(old_main) = load_tokens(secrets, account_id) {
        if old_main.is_official() && is_usable_contacts_token(&old_main) {
            let old_scopes = token_people_scope_status(&old_main);
            if !scopes_cover(new_scopes, old_scopes) {
                let _ = save_tokens_at_key(secrets, &people_key, &old_main);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn finish_gmail_login_with_retry_and_expected(
    gmail: &GmailProvider,
    db: &Database,
    secrets: &dyn SecretStore,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    expected_email: Option<&str>,
    retry_delays: &[Duration],
) -> hearth_core::Result<Account> {
    let new_id = format!("acc-gmail-{}", uuid::Uuid::new_v4());
    let exchanged = gmail
        .exchange_code(&new_id, code, code_verifier, redirect_uri)
        .await?;
    if exchanged
        .scope
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        && !token_has_gmail_modify_scope(&exchanged)
    {
        let _ = secrets.delete_secret(&token_secret_key(&new_id));
        return Err(HearthError::Provider {
            provider: "gmail".to_string(),
            message: "Gmail access (gmail.modify) was not granted. Nothing was saved; sign in again and allow Gmail access to connect this account.".to_string(),
        });
    }

    let now = Utc::now();
    let mut account = Account {
        id: new_id.clone(),
        provider: MailProviderKind::Gmail,
        email: String::new(),
        display_name: None,
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: None,
        created_at: now,
        updated_at: now,
    };
    let email = match fetch_email_with_retry(gmail, &account, retry_delays).await {
        Ok(addr) => addr,
        Err(e) => {
            // Drop the tokens stored under the unsaved id so nothing is left behind.
            let _ = secrets.delete_secret(&token_secret_key(&new_id));
            return Err(HearthError::Provider {
                provider: "gmail".to_string(),
                message: format!(
                    "Signed in to Google, but Hearth Mail could not read your Gmail address ({e}). Nothing was saved; click Sign in with Google to try again."
                ),
            });
        }
    };

    if let Some(expected) = expected_email.map(str::trim).filter(|s| !s.is_empty()) {
        if !email.eq_ignore_ascii_case(expected) {
            let _ = secrets.delete_secret(&token_secret_key(&new_id));
            return Err(HearthError::Provider {
                provider: "gmail".to_string(),
                message: DIFFERENT_ACCOUNT_ERROR_MESSAGE.to_string(),
            });
        }
    }

    let existing = db
        .list_accounts()?
        .into_iter()
        .find(|a| a.provider == MailProviderKind::Gmail && a.email.eq_ignore_ascii_case(&email));
    if let Some(mut existing) = existing {
        let mut tokens = load_tokens(secrets, &new_id)?;
        let has_new_refresh = tokens
            .refresh_token
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_new_refresh {
            let old_official_refresh = load_tokens(secrets, &existing.id)
                .ok()
                .filter(|old| old.is_official())
                .and_then(|old| old.refresh_token)
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty());
            if let Some(refresh_token) = old_official_refresh {
                tokens.refresh_token = Some(refresh_token);
            } else {
                let _ = secrets.delete_secret(&token_secret_key(&new_id));
                return Err(HearthError::Provider {
                    provider: "gmail".to_string(),
                    message: "Google did not return a refresh token. Try signing in again, or remove Hearth Mail in your Google Account permissions and reconnect."
                        .to_string(),
                });
            }
        }
        preserve_contacts_tokens_on_reconnect(db, secrets, &existing.id, &tokens);
        gmail.delete_legacy_byo_isolated_tokens(&existing.id);
        save_tokens(secrets, &existing.id, &tokens)?;
        let _ = secrets.delete_secret(&token_secret_key(&new_id));
        existing.updated_at = now;
        storage::upsert_account(db, &existing)?;
        db.clear_account_reconnect_required(&existing.id, now)?;
        cleanup_legacy_oauth_client_if_unused(db, secrets);
        return Ok(existing);
    }

    account.email = email;
    account.display_name = Some(account.email.clone());
    storage::upsert_account(db, &account)?;
    hearth_core::ensure_account_draft_sync_row(db, &account.id, MailProviderKind::Gmail)?;
    cleanup_legacy_oauth_client_if_unused(db, secrets);
    Ok(account)
}

/// Opens `url` in the default browser (macOS `open`; `xdg-open` / `start` elsewhere).
pub fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = std::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler")
            .creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not open the browser: {e}"))
}

#[tauri::command]
pub async fn get_gmail_oauth_client_status(
    state: State<'_, AppState>,
) -> Result<GmailOAuthClientStatus, String> {
    Ok(gmail_client_status(&state))
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    if !is_allowed_external_url(&url) {
        return Err(HearthError::InvalidUrl(
            "Only approved mail provider setup, sign-in, hearthmail.app, and Hearth Mail release pages can be opened from Hearth Mail"
                .to_string(),
        )
        .to_string());
    }
    open_in_browser(url.trim())
}

/// Opens a link the user clicked in an email body in the default browser (or mail handler).
#[tauri::command]
pub async fn open_email_link(url: String) -> Result<(), String> {
    let target = email_link_target(&url).ok_or_else(|| {
        HearthError::InvalidUrl("Only web (http/https) and mailto links can be opened".to_string())
            .to_string()
    })?;
    open_in_browser(&target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::InMemorySecretStore;
    use hearth_mail_gmail::{
        GmailConfig, GmailOAuthClient, InMemoryNetworkLogSink, LegacyOAuthClientKind,
        LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY,
    };
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;

    const FAKE_ID: &str = "000000000000-synthetictestclient.apps.googleusercontent.com";

    #[test]
    fn email_links_allow_only_web_and_mailto() {
        assert_eq!(
            email_link_target(" https://example.com/a?b=1 ").as_deref(),
            Some("https://example.com/a?b=1")
        );
        assert!(email_link_target("http://example.com").is_some());
        assert!(email_link_target("mailto:someone@example.com").is_some());
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "x-apple.systempreferences:",
            "https://user:pw@example.com/",
            "/relative/path",
            "",
        ] {
            assert!(email_link_target(bad).is_none(), "{bad} should be rejected");
        }
    }

    #[test]
    fn external_url_allowlist_is_strict() {
        assert!(!is_allowed_external_url(
            "https://console.cloud.google.com/apis/credentials"
        ));
        assert!(is_allowed_external_url(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=x"
        ));
        assert!(is_allowed_external_url(
            "https://myaccount.google.com/apppasswords"
        ));
        assert!(is_allowed_external_url("https://account.apple.com/"));
        assert!(is_allowed_external_url(
            "https://app.fastmail.com/settings/security/apps"
        ));
        assert!(is_allowed_external_url(
            "https://www.fastmail.help/hc/en-us/articles/360058752854"
        ));
        assert!(is_allowed_external_url(
            "https://login.yahoo.com/myaccount/security/"
        ));
        assert!(is_allowed_external_url(
            "https://help.yahoo.com/kb/generate-third-party-passwords-sln15241.html"
        ));
        assert!(is_allowed_external_url(
            "https://hearthmail.app/privacy.html"
        ));
        assert!(!is_allowed_external_url(
            "http://hearthmail.app/privacy.html"
        ));
        assert!(!is_allowed_external_url(
            "https://hearthmail.app.evil.test/privacy.html"
        ));
        assert!(!is_allowed_external_url("http://console.cloud.google.com/"));
        assert!(!is_allowed_external_url(
            "https://console.cloud.google.com.evil.test/"
        ));
        assert!(!is_allowed_external_url(
            "https://user@accounts.google.com/"
        ));
        assert!(!is_allowed_external_url(
            "https://accounts.google.com:8443/"
        ));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("https://example.com/"));
        assert!(!is_allowed_external_url("not a url"));
    }

    #[test]
    fn external_url_allowlist_allows_only_hearth_mail_github_releases() {
        for allowed in [
            "https://github.com/gu-xie/hearth-mail/releases",
            "https://github.com/gu-xie/hearth-mail/releases/",
            "https://github.com/gu-xie/hearth-mail/releases/latest",
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18#notes",
            "https://github.com/gu-xie/hearth-mail/releases?page=2",
        ] {
            assert!(is_allowed_external_url(allowed), "{allowed} should be allowed");
        }

        for rejected in [
            "https://github.com/",
            "https://github.com/gu-xie/hearth-mail",
            "https://github.com/gu-xie/hearth-mail/issues/150",
            "https://github.com/gu-xie/hearth-mail/pull/148",
            "https://github.com/gu-xie/hearth-mail/releases/../issues/150",
            "https://github.com/gu-xie/hearth-mail/releases/%2e%2e/issues/150",
            "https://github.com/gu-xie/hearth-mail/releases/%2E%2E/issues/150",
            "https://github.com/gu-xie/hearth-mail/releases-other",
            "https://github.com/other/hearth-mail/releases/tag/v0.11.18",
            "https://github.com/gu-xie/other-repo/releases/tag/v0.11.18",
            "http://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
            "https://github.com.evil.test/gu-xie/hearth-mail/releases/tag/v0.11.18",
            "https://evil-github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
            "https://api.github.com/repos/gu-xie/hearth-mail/releases",
            "https://user@github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
            "https://github.com:8443/gu-xie/hearth-mail/releases/tag/v0.11.18",
        ] {
            assert!(
                !is_allowed_external_url(rejected),
                "{rejected} should be rejected"
            );
        }
    }

    fn official_client() -> GmailOAuthClient {
        GmailOAuthClient {
            client_id: FAKE_ID.to_string(),
            client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
        }
    }

    fn read_full_http_request_sync(stream: &mut std::net::TcpStream) -> String {
        let mut req_buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;
        while let Ok(n) = stream.read(&mut tmp) {
            if n == 0 {
                break;
            }
            req_buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    header_end = Some(end);
                    let headers = String::from_utf8_lossy(&req_buf[..pos]);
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
                if req_buf.len() >= end + content_length {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&req_buf).into_owned()
    }

    fn write_http_response_and_shutdown_sync(stream: &mut std::net::TcpStream, resp: &[u8]) {
        let _ = stream.write_all(resp);
        let _ = stream.flush();
        let _ = stream.shutdown(std::net::Shutdown::Write);
    }

    fn spawn_google_mock(email: &'static str, requests: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let req = read_full_http_request_sync(&mut stream);
                let body = if req.starts_with("POST /token") {
                    serde_json::json!({
                        "access_token": "synthetic-access",
                        "refresh_token": "synthetic-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer"
                    })
                    .to_string()
                } else {
                    serde_json::json!({ "emailAddress": email, "historyId": "1" }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown_sync(&mut stream, resp.as_bytes());
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn finish_login_uses_profile_email_and_reconnect_does_not_duplicate() {
        let base = spawn_google_mock("jordan.lee@synthetic-mail.example", 4);
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail = gmail_for(&base, secrets.clone());

        let first = finish_gmail_login(
            &gmail,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
        assert_eq!(first.email, "jordan.lee@synthetic-mail.example");

        let second = finish_gmail_login(
            &gmail,
            &db,
            secrets.as_ref(),
            "c2",
            "v2",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
        assert_eq!(second.id, first.id);
        assert_eq!(db.list_accounts().unwrap().len(), 1);
        assert!(secrets.has_secret(&token_secret_key(&first.id)).unwrap());
    }

    #[tokio::test]
    async fn new_gmail_account_added_post_disclosure_gets_unseen_draft_sync_notice_ac111() {
        let base = spawn_google_mock("casey.new@synthetic-mail.example", 4);
        let db = Database::open_in_memory().unwrap();
        hearth_core::complete_draft_sync_disclosure(&db, &[]).unwrap();

        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail = gmail_for(&base, secrets.clone());

        let acc = finish_gmail_login(
            &gmail,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
        let ds = hearth_core::get_draft_sync_state(&db).unwrap();
        let setting = ds
            .accounts
            .iter()
            .find(|a| a.account_id == acc.id)
            .expect("draft sync row for new gmail account");
        assert!(setting.enabled);
        assert!(
            !setting.notice_seen,
            "new Gmail account added after disclosure must trigger AC 111 notice"
        );

        // User dismisses notice and turns sync off; reconnecting same address preserves both.
        hearth_core::dismiss_account_draft_sync_notice(&db, &acc.id).unwrap();
        hearth_core::set_account_draft_sync(&db, &acc.id, false).unwrap();

        let reconnected = finish_gmail_login(
            &gmail,
            &db,
            secrets.as_ref(),
            "c2",
            "v2",
            "http://127.0.0.1/cb",
        )
        .await
        .unwrap();
        assert_eq!(reconnected.id, acc.id);
        let ds_after = hearth_core::get_draft_sync_state(&db).unwrap();
        let setting_after = ds_after
            .accounts
            .iter()
            .find(|a| a.account_id == acc.id)
            .unwrap();
        assert!(!setting_after.enabled);
        assert!(setting_after.notice_seen);
    }

    /// Token requests succeed; the first `profile_failures` profile requests get a 503, then
    /// the profile returns `email`.
    fn spawn_flaky_profile_mock(
        email: &'static str,
        profile_failures: usize,
        requests: usize,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut failures_left = profile_failures;
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let req = read_full_http_request_sync(&mut stream);
                let (status, body) = if req.starts_with("POST /token") {
                    (
                        "200 OK",
                        serde_json::json!({
                            "access_token": "synthetic-access",
                            "refresh_token": "synthetic-refresh",
                            "expires_in": 3600,
                            "token_type": "Bearer"
                        })
                        .to_string(),
                    )
                } else if failures_left > 0 {
                    failures_left -= 1;
                    (
                        "503 Service Unavailable",
                        serde_json::json!({ "error": { "code": 503, "message": "backendError" } })
                            .to_string(),
                    )
                } else {
                    (
                        "200 OK",
                        serde_json::json!({ "emailAddress": email, "historyId": "1" }).to_string(),
                    )
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown_sync(&mut stream, resp.as_bytes());
            }
        });
        format!("http://{addr}")
    }

    fn gmail_for(base: &str, secrets: Arc<InMemorySecretStore>) -> GmailProvider {
        GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.to_string(),
                oauth_token_url: format!("{base}/token"),
                hearth_oauth_client: Some(official_client()),
                ..GmailConfig::default()
            },
            secrets,
            Arc::new(InMemoryNetworkLogSink::new()),
        )
    }

    const FAST_RETRY: [Duration; 2] = [Duration::from_millis(5), Duration::from_millis(5)];

    #[tokio::test]
    async fn finish_login_retries_a_failed_profile_lookup() {
        // token, profile 503, profile 503, profile 200
        let base = spawn_flaky_profile_mock("riley.chen@synthetic-mail.example", 2, 4);
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail = gmail_for(&base, secrets.clone());

        let account = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert_eq!(account.email, "riley.chen@synthetic-mail.example");
        assert_eq!(db.list_accounts().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn finish_login_fails_without_a_placeholder_and_a_later_sign_in_adds_one_account() {
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());

        // token, then the profile fails on all three attempts.
        let base = spawn_flaky_profile_mock("riley.chen@synthetic-mail.example", 3, 4);
        let gmail = gmail_for(&base, secrets.clone());
        let err = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("could not read your Gmail address"), "{err}");
        assert!(err.contains("Nothing was saved"), "{err}");
        assert!(
            db.list_accounts().unwrap().is_empty(),
            "no placeholder account"
        );
        assert!(
            !secrets.item_keys().iter().any(|k| k.contains("acc-gmail-")),
            "tokens for the unsaved account are removed: {:?}",
            secrets.item_keys()
        );

        // Signing in again (profile works now) creates exactly one account, and a third
        // sign-in updates it instead of adding another.
        let base = spawn_google_mock("riley.chen@synthetic-mail.example", 4);
        let gmail = gmail_for(&base, secrets.clone());
        let first = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c2",
            "v2",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        let again = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c3",
            "v3",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert_eq!(again.id, first.id);
        let accounts = db.list_accounts().unwrap();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].email, "riley.chen@synthetic-mail.example");
    }

    #[tokio::test]
    async fn migrate_legacy_byo_accounts_preserves_data_and_cleans_up_on_reconnect() {
        let dir = std::env::temp_dir().join(format!("hearth-onb-mig-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now();

        let official_acc = Account {
            id: "acc-official".to_string(),
            provider: MailProviderKind::Gmail,
            email: "official@synthetic-mail.example".to_string(),
            display_name: Some("Official".to_string()),
            avatar_url: None,
            sync_cursor: Some("100".to_string()),
            last_sync_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        let legacy_acc = Account {
            id: "acc-legacy".to_string(),
            provider: MailProviderKind::Gmail,
            email: "legacy@synthetic-mail.example".to_string(),
            display_name: Some("Legacy".to_string()),
            avatar_url: None,
            sync_cursor: Some("200".to_string()),
            last_sync_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&db, &official_acc).unwrap();
        storage::upsert_account(&db, &legacy_acc).unwrap();

        save_tokens(
            secrets.as_ref(),
            "acc-official",
            &OAuthTokens {
                access_token: "off-a".to_string(),
                refresh_token: Some("off-r".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some(hearth_mail_gmail::GMAIL_MODIFY_SCOPE.to_string()),
                expires_at: Some(now + chrono::Duration::minutes(30)),
                client_kind: LegacyOAuthClientKind::Hearth,
            },
        )
        .unwrap();
        save_tokens(
            secrets.as_ref(),
            "acc-legacy",
            &OAuthTokens {
                access_token: "byo-a".to_string(),
                refresh_token: Some("byo-r".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some(hearth_mail_gmail::GMAIL_MODIFY_SCOPE.to_string()),
                expires_at: Some(now + chrono::Duration::minutes(30)),
                client_kind: LegacyOAuthClientKind::BringYourOwn,
            },
        )
        .unwrap();
        secrets
            .set_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY, r#"{"client_id":"old"}"#)
            .unwrap();

        // First migration run flags legacy BYO account, leaves official untouched, keeps client secret while BYO remains.
        migrate_legacy_byo_oauth_accounts(&db, secrets.as_ref());
        let off_state = db.get_account_reconnect_state("acc-official").unwrap();
        assert!(!off_state.is_some_and(|(req, _)| req));
        let leg_state = db
            .get_account_reconnect_state("acc-legacy")
            .unwrap()
            .unwrap();
        assert!(leg_state.0);
        assert_eq!(leg_state.1.as_deref(), Some(LEGACY_BYO_RECONNECT_MESSAGE));
        assert!(secrets
            .has_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY)
            .unwrap());

        // Second run is idempotent.
        migrate_legacy_byo_oauth_accounts(&db, secrets.as_ref());
        assert_eq!(db.list_accounts().unwrap().len(), 2);

        // Wrong-account reconnect is rejected without overwriting credentials or adding a duplicate.
        let wrong_base = spawn_google_mock("someone.else@synthetic-mail.example", 2);
        let wrong_gmail = gmail_for(&wrong_base, secrets.clone());
        let err = finish_gmail_login_with_retry_and_expected(
            &wrong_gmail,
            &db,
            secrets.as_ref(),
            "cw",
            "vw",
            "http://127.0.0.1/cb",
            Some("legacy@synthetic-mail.example"),
            &FAST_RETRY,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains(DIFFERENT_ACCOUNT_ERROR_MESSAGE), "{err}");
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        assert!(load_tokens(secrets.as_ref(), "acc-legacy")
            .unwrap()
            .is_legacy_byo());

        // Matching reconnect upgrades tokens to official, preserves account id, clears reconnect flag,
        // and removes obsolete legacy hearth.gmail.oauth_client secret.
        let ok_base = spawn_google_mock("legacy@synthetic-mail.example", 2);
        let ok_gmail = gmail_for(&ok_base, secrets.clone());
        let reconnected = finish_gmail_login_with_retry_and_expected(
            &ok_gmail,
            &db,
            secrets.as_ref(),
            "cok",
            "vok",
            "http://127.0.0.1/cb",
            Some("legacy@synthetic-mail.example"),
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert_eq!(reconnected.id, "acc-legacy");
        assert!(load_tokens(secrets.as_ref(), "acc-legacy")
            .unwrap()
            .is_official());
        let cleared = db.get_account_reconnect_state("acc-legacy").unwrap();
        assert!(!cleared.is_some_and(|(req, _)| req));
        assert!(!secrets
            .has_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY)
            .unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn spawn_scoped_google_mock(
        email: &'static str,
        token_scope: &'static str,
        requests: usize,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let req = read_full_http_request_sync(&mut stream);
                let body = if req.starts_with("POST /token") {
                    serde_json::json!({
                        "access_token": "synthetic-new-access",
                        "refresh_token": "synthetic-new-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": token_scope
                    })
                    .to_string()
                } else {
                    serde_json::json!({ "emailAddress": email, "historyId": "2" }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown_sync(&mut stream, resp.as_bytes());
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn finish_login_fails_when_gmail_modify_scope_is_missing() {
        let base = spawn_scoped_google_mock(
            "noscope@example.com",
            hearth_mail_gmail::GOOGLE_PEOPLE_CONTACTS_SCOPE,
            2,
        );
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail = gmail_for(&base, secrets.clone());

        let err = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("Gmail permission was not granted") || err.contains("gmail.modify"),
            "{err}"
        );
        assert!(db.list_accounts().unwrap().is_empty());
        assert!(!secrets.item_keys().iter().any(|k| k.contains("acc-gmail-")));
    }

    #[tokio::test]
    async fn reconnect_preserves_valid_isolated_people_tokens_when_new_grant_lacks_contacts() {
        let base = spawn_scoped_google_mock(
            "reconnect.isolated@example.com",
            hearth_mail_gmail::GMAIL_MODIFY_SCOPE,
            4,
        );
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail = gmail_for(&base, secrets.clone());

        let first = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();

        // Seed a valid isolated People token on this account.
        let people_tokens = OAuthTokens {
            access_token: "synthetic-people-access".to_string(),
            refresh_token: Some("synthetic-people-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some(format!(
                "{} {}",
                hearth_mail_gmail::GOOGLE_PEOPLE_CONTACTS_SCOPE,
                hearth_mail_gmail::GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE
            )),
            expires_at: Some(Utc::now() + chrono::Duration::minutes(30)),
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        save_tokens_at_key(
            secrets.as_ref(),
            &people_token_secret_key(&first.id),
            &people_tokens,
        )
        .unwrap();

        // Same-email reconnect returns gmail.modify ONLY -> isolated People token MUST be kept.
        let second = finish_gmail_login_with_retry(
            &gmail,
            &db,
            secrets.as_ref(),
            "c2",
            "v2",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert_eq!(second.id, first.id);
        assert!(gmail.has_people_authorization(&first.id));
        let kept =
            load_tokens_at_key(secrets.as_ref(), &people_token_secret_key(&first.id)).unwrap();
        assert_eq!(
            kept.refresh_token.as_deref(),
            Some("synthetic-people-refresh")
        );
    }

    #[tokio::test]
    async fn reconnect_preserves_previous_main_contacts_token_unless_user_disabled() {
        // 1. Initial sign-in grants contacts on main token; reconnect lacks contacts -> preserved.
        let base_full = spawn_scoped_google_mock(
            "preserve.main@example.com",
            "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/contacts.other.readonly",
            2,
        );
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail_full = gmail_for(&base_full, secrets.clone());

        let first = finish_gmail_login_with_retry(
            &gmail_full,
            &db,
            secrets.as_ref(),
            "c1",
            "v1",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert!(gmail_full.has_people_authorization(&first.id));
        assert!(!secrets
            .has_secret(&people_token_secret_key(&first.id))
            .unwrap());

        let base_mail_only = spawn_scoped_google_mock(
            "preserve.main@example.com",
            hearth_mail_gmail::GMAIL_MODIFY_SCOPE,
            2,
        );
        let gmail_mail_only = gmail_for(&base_mail_only, secrets.clone());
        let second = finish_gmail_login_with_retry(
            &gmail_mail_only,
            &db,
            secrets.as_ref(),
            "c2",
            "v2",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert_eq!(second.id, first.id);
        assert!(
            gmail_mail_only.has_people_authorization(&first.id),
            "previous main contacts token should be preserved into isolated people_tokens"
        );
        assert!(secrets
            .has_secret(&people_token_secret_key(&first.id))
            .unwrap());

        // 2. When NO valid contacts token existed before, reconnect results in Not granted.
        let base_no_contacts = spawn_scoped_google_mock(
            "never.granted@example.com",
            hearth_mail_gmail::GMAIL_MODIFY_SCOPE,
            4,
        );
        let gmail_none = gmail_for(&base_no_contacts, secrets.clone());
        let third = finish_gmail_login_with_retry(
            &gmail_none,
            &db,
            secrets.as_ref(),
            "c3",
            "v3",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        let fourth = finish_gmail_login_with_retry(
            &gmail_none,
            &db,
            secrets.as_ref(),
            "c4",
            "v4",
            "http://127.0.0.1/cb",
            &FAST_RETRY,
        )
        .await
        .unwrap();
        assert_eq!(fourth.id, third.id);
        assert!(!gmail_none.has_people_authorization(&third.id));
    }
}
