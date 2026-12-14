//! First-run onboarding support: the Gmail OAuth client import (Keychain only), finishing a
//! Gmail sign-in, and opening allow-listed setup pages in the user's browser.

use chrono::Utc;
use hearth_core::{Account, Database, HearthError, MailProviderKind, SecretStore};
use hearth_mail_gmail::oauth::{load_tokens, save_tokens};
use hearth_mail_gmail::{
    client_from_parts, delete_oauth_client, parse_client_secret_json, save_oauth_client,
    token_secret_key, GmailOAuthClientStatus, GmailProvider,
};
use tauri::State;
use url::Url;

use crate::state::AppState;
use crate::storage;

/// Hosts the app may open in the user's browser: Google's sign-in page and the Google Cloud
/// Console pages linked from the setup checklist. Opening a page is not an app network call.
pub const EXTERNAL_URL_ALLOWLIST: &[&str] = &[
    "accounts.google.com",
    "console.cloud.google.com",
    "developers.google.com",
    "support.google.com",
];

/// `https` URLs on [`EXTERNAL_URL_ALLOWLIST`] only, with no embedded credentials or custom port.
pub fn is_allowed_external_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw.trim()) else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url
            .host_str()
            .is_some_and(|h| EXTERNAL_URL_ALLOWLIST.contains(&h))
}

pub fn gmail_client_status(state: &AppState) -> GmailOAuthClientStatus {
    state.gmail_provider.oauth_client_status()
}

pub fn import_gmail_client_json(
    state: &AppState,
    json: &str,
) -> Result<GmailOAuthClientStatus, String> {
    let client = parse_client_secret_json(json).map_err(|e| e.to_string())?;
    save_oauth_client(state.secrets.as_ref(), &client).map_err(|e| e.to_string())?;
    Ok(gmail_client_status(state))
}

pub fn set_gmail_client_parts(
    state: &AppState,
    client_id: &str,
    client_secret: Option<&str>,
) -> Result<GmailOAuthClientStatus, String> {
    let client = client_from_parts(client_id, client_secret).map_err(|e| e.to_string())?;
    save_oauth_client(state.secrets.as_ref(), &client).map_err(|e| e.to_string())?;
    Ok(gmail_client_status(state))
}

pub fn clear_gmail_client(state: &AppState) -> Result<GmailOAuthClientStatus, String> {
    delete_oauth_client(state.secrets.as_ref()).map_err(|e| e.to_string())?;
    Ok(gmail_client_status(state))
}

/// Finishes a Gmail sign-in: exchanges the code, reads the mailbox address, and stores the
/// account. Signing in again with an address that is already connected refreshes that
/// account's Keychain tokens instead of adding a duplicate.
pub async fn finish_gmail_login(
    gmail: &GmailProvider,
    db: &Database,
    secrets: &dyn SecretStore,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> hearth_core::Result<Account> {
    let new_id = format!("acc-gmail-{}", uuid::Uuid::new_v4());
    gmail
        .exchange_code(&new_id, code, code_verifier, redirect_uri)
        .await?;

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
    let email = gmail.fetch_account_email(&account).await.ok().flatten();

    if let Some(addr) = email.as_deref() {
        let existing = db
            .list_accounts()?
            .into_iter()
            .find(|a| a.provider == MailProviderKind::Gmail && a.email.eq_ignore_ascii_case(addr));
        if let Some(mut existing) = existing {
            let tokens = load_tokens(secrets, &new_id)?;
            save_tokens(secrets, &existing.id, &tokens)?;
            let _ = secrets.delete_secret(&token_secret_key(&new_id));
            existing.updated_at = now;
            storage::upsert_account(db, &existing)?;
            return Ok(existing);
        }
    }

    account.email = email.unwrap_or_else(|| "Gmail account".to_string());
    account.display_name = Some(account.email.clone());
    storage::upsert_account(db, &account)?;
    Ok(account)
}

/// Opens `url` in the default browser (macOS `open`; `xdg-open` / `start` elsewhere).
pub fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", ""]);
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
pub async fn import_gmail_oauth_client(
    state: State<'_, AppState>,
    json: String,
) -> Result<GmailOAuthClientStatus, String> {
    import_gmail_client_json(&state, &json)
}

#[tauri::command]
pub async fn set_gmail_oauth_client(
    state: State<'_, AppState>,
    client_id: String,
    client_secret: Option<String>,
) -> Result<GmailOAuthClientStatus, String> {
    set_gmail_client_parts(&state, &client_id, client_secret.as_deref())
}

#[tauri::command]
pub async fn clear_gmail_oauth_client(
    state: State<'_, AppState>,
) -> Result<GmailOAuthClientStatus, String> {
    clear_gmail_client(&state)
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    if !is_allowed_external_url(&url) {
        return Err(HearthError::InvalidUrl(
            "Only Google sign-in and Google Cloud Console pages can be opened from Hearth Mail"
                .to_string(),
        )
        .to_string());
    }
    open_in_browser(url.trim())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::InMemorySecretStore;
    use hearth_mail_gmail::{GmailConfig, GmailOAuthClientSource, InMemoryNetworkLogSink};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;

    const FAKE_ID: &str = "000000000000-synthetictestclient.apps.googleusercontent.com";

    #[test]
    fn external_url_allowlist_is_strict() {
        assert!(is_allowed_external_url(
            "https://console.cloud.google.com/apis/credentials"
        ));
        assert!(is_allowed_external_url(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=x"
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
    fn client_import_goes_to_secret_store_not_config() {
        let dir = std::env::temp_dir().join(format!("hearth-onb-{}", uuid::Uuid::new_v4()));
        let cfg_path = dir.join("config.toml");
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), cfg_path.clone());

        let json = format!(
            r#"{{"installed":{{"client_id":"{FAKE_ID}","client_secret":"SYNTHETIC-not-a-secret","project_id":"synthetic"}}}}"#
        );
        let status = import_gmail_client_json(&state, &json).unwrap();
        assert!(status.configured);
        assert_eq!(status.source, GmailOAuthClientSource::Keychain);
        assert!(secrets
            .get_secret(hearth_mail_gmail::GMAIL_OAUTH_CLIENT_SECRET_KEY)
            .unwrap()
            .unwrap()
            .contains("SYNTHETIC-not-a-secret"));

        // Saving config never writes the client.
        let cfg = state.read_config().unwrap();
        state.update_config(cfg).unwrap();
        let toml = std::fs::read_to_string(&cfg_path).unwrap();
        assert!(!toml.contains("synthetictestclient"));
        assert!(!toml.contains("SYNTHETIC-not-a-secret"));

        assert!(import_gmail_client_json(&state, r#"{"web":{"client_id":"x"}}"#).is_err());
        let pasted = set_gmail_client_parts(&state, FAKE_ID, None).unwrap();
        assert!(!pasted.has_client_secret);
        let cleared = clear_gmail_client(&state).unwrap();
        assert!(!cleared.configured || cleared.source == GmailOAuthClientSource::Env);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn spawn_google_mock(email: &'static str, requests: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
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
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn finish_login_uses_profile_email_and_reconnect_does_not_duplicate() {
        let base = spawn_google_mock("jordan.lee@synthetic-mail.example", 4);
        let db = Database::open_in_memory().unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let gmail = GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                client_id: FAKE_ID.to_string(),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(InMemoryNetworkLogSink::new()),
        );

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
}
