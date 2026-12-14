//! Gmail OAuth "Desktop app" client credentials: parsing Google Cloud Console's
//! `client_secret_*.json`, validating a pasted Client ID, and storing both exclusively in the
//! `SecretStore` (macOS Keychain in production). Nothing here is ever written to `config.toml`.

use std::fmt;

use hearth_core::{HearthError, Result, SecretStore};
use serde::{Deserialize, Serialize};

/// `SecretStore` item holding the imported Gmail OAuth client (`{"client_id", "client_secret"}`).
pub const GMAIL_OAUTH_CLIENT_SECRET_KEY: &str = "hearth.gmail.oauth_client";
/// Legacy environment variable fallback for the Client ID (used only when the Keychain has none).
pub const GMAIL_CLIENT_ID_ENV: &str = "HEARTH_GMAIL_CLIENT_ID";
/// Legacy environment variable fallback for the client secret.
pub const GMAIL_CLIENT_SECRET_ENV: &str = "HEARTH_GMAIL_CLIENT_SECRET";

const CLIENT_ID_SUFFIX: &str = ".apps.googleusercontent.com";

/// Gmail OAuth client credentials. `Debug` never prints the secret.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GmailOAuthClient {
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
    /// Google Cloud project id from the imported JSON (not secret; shown in Settings).
    #[serde(default)]
    pub project_id: Option<String>,
}

impl fmt::Debug for GmailOAuthClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GmailOAuthClient")
            .field("client_id", &mask_client_id(&self.client_id))
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .field("project_id", &self.project_id)
            .finish()
    }
}

/// Where the effective Gmail OAuth client came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GmailOAuthClientSource {
    Keychain,
    Env,
    None,
}

/// Non-secret summary of the configured Gmail OAuth client, safe to send to the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GmailOAuthClientStatus {
    pub configured: bool,
    pub source: GmailOAuthClientSource,
    /// Masked Client ID such as `1234…apps.googleusercontent.com`.
    pub client_id_hint: Option<String>,
    pub has_client_secret: bool,
    pub project_id: Option<String>,
}

#[derive(Deserialize)]
struct ClientSecretFile {
    installed: Option<ClientSecretSection>,
    web: Option<ClientSecretSection>,
}

#[derive(Deserialize)]
struct ClientSecretSection {
    client_id: Option<String>,
    client_secret: Option<String>,
    project_id: Option<String>,
}

/// Validates a Google OAuth Client ID (`<digits>-<id>.apps.googleusercontent.com`).
pub fn validate_client_id(raw: &str) -> Result<String> {
    let id = raw.trim();
    if id.is_empty() {
        return Err(HearthError::Config("Client ID is empty".to_string()));
    }
    let valid_chars = id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_');
    let prefix = id.strip_suffix(CLIENT_ID_SUFFIX).unwrap_or("");
    if !valid_chars || prefix.is_empty() || prefix.contains('.') {
        return Err(HearthError::Config(format!(
            "That doesn't look like a Google OAuth Client ID (expected something ending in '{CLIENT_ID_SUFFIX}')"
        )));
    }
    Ok(id.to_string())
}

/// Parses the `client_secret_*.json` downloaded from Google Cloud Console.
///
/// Only "Desktop app" clients (`"installed"`) are accepted: the loopback redirect used by
/// Hearth Mail is not allowed for "Web application" clients.
pub fn parse_client_secret_json(raw: &str) -> Result<GmailOAuthClient> {
    let parsed: ClientSecretFile = serde_json::from_str(raw.trim()).map_err(|_| {
        HearthError::Config(
            "Not a Google OAuth client file. Download the JSON for a Desktop app client from Google Cloud Console → Credentials."
                .to_string(),
        )
    })?;
    let section = match (parsed.installed, parsed.web) {
        (Some(installed), _) => installed,
        (None, Some(_)) => {
            return Err(HearthError::Config(
                "This is a \"Web application\" client. Create an OAuth client of type \"Desktop app\" instead; Gmail's loopback sign-in only works with Desktop clients."
                    .to_string(),
            ))
        }
        (None, None) => {
            return Err(HearthError::Config(
                "The JSON has no \"installed\" section. Download the JSON for a Desktop app OAuth client."
                    .to_string(),
            ))
        }
    };
    let client_id = validate_client_id(section.client_id.as_deref().unwrap_or(""))?;
    Ok(GmailOAuthClient {
        client_id,
        client_secret: section
            .client_secret
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        project_id: section
            .project_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
    })
}

/// Builds a client from a pasted Client ID and optional secret.
pub fn client_from_parts(client_id: &str, client_secret: Option<&str>) -> Result<GmailOAuthClient> {
    Ok(GmailOAuthClient {
        client_id: validate_client_id(client_id)?,
        client_secret: client_secret
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        project_id: None,
    })
}

/// Stores the client in the `SecretStore` (Keychain) under [`GMAIL_OAUTH_CLIENT_SECRET_KEY`].
pub fn save_oauth_client(secrets: &dyn SecretStore, client: &GmailOAuthClient) -> Result<()> {
    let serialized =
        serde_json::to_string(client).map_err(|e| HearthError::Serialization(e.to_string()))?;
    secrets.set_secret(GMAIL_OAUTH_CLIENT_SECRET_KEY, &serialized)
}

/// Loads the Keychain-stored client, if any. A corrupt entry is treated as absent.
pub fn load_oauth_client(secrets: &dyn SecretStore) -> Result<Option<GmailOAuthClient>> {
    let Some(raw) = secrets.get_secret(GMAIL_OAUTH_CLIENT_SECRET_KEY)? else {
        return Ok(None);
    };
    Ok(serde_json::from_str::<GmailOAuthClient>(&raw)
        .ok()
        .filter(|c| !c.client_id.trim().is_empty()))
}

/// Removes the Keychain-stored client.
pub fn delete_oauth_client(secrets: &dyn SecretStore) -> Result<()> {
    secrets.delete_secret(GMAIL_OAUTH_CLIENT_SECRET_KEY)
}

/// Resolves the effective client: Keychain first, then the `env_fallback` (built from the
/// legacy env vars at startup), else `None`.
pub fn resolve_oauth_client(
    secrets: &dyn SecretStore,
    env_fallback: Option<&GmailOAuthClient>,
) -> (Option<GmailOAuthClient>, GmailOAuthClientSource) {
    if let Ok(Some(client)) = load_oauth_client(secrets) {
        return (Some(client), GmailOAuthClientSource::Keychain);
    }
    match env_fallback.filter(|c| !c.client_id.trim().is_empty()) {
        Some(client) => (Some(client.clone()), GmailOAuthClientSource::Env),
        None => (None, GmailOAuthClientSource::None),
    }
}

/// Reads the legacy `HEARTH_GMAIL_CLIENT_ID` / `HEARTH_GMAIL_CLIENT_SECRET` env vars.
pub fn env_oauth_client() -> Option<GmailOAuthClient> {
    let id = std::env::var(GMAIL_CLIENT_ID_ENV).ok()?;
    if id.trim().is_empty() {
        return None;
    }
    Some(GmailOAuthClient {
        client_id: id.trim().to_string(),
        client_secret: std::env::var(GMAIL_CLIENT_SECRET_ENV)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        project_id: None,
    })
}

/// Non-secret status for the UI.
pub fn oauth_client_status(
    secrets: &dyn SecretStore,
    env_fallback: Option<&GmailOAuthClient>,
) -> GmailOAuthClientStatus {
    let (client, source) = resolve_oauth_client(secrets, env_fallback);
    GmailOAuthClientStatus {
        configured: client.is_some(),
        source,
        client_id_hint: client.as_ref().map(|c| mask_client_id(&c.client_id)),
        has_client_secret: client.as_ref().is_some_and(|c| c.client_secret.is_some()),
        project_id: client.and_then(|c| c.project_id),
    }
}

/// Masks a Client ID for display: first 4 characters + `…` + the Google suffix.
pub fn mask_client_id(client_id: &str) -> String {
    let id = client_id.trim();
    let head: String = id.chars().take(4).collect();
    if id.ends_with(CLIENT_ID_SUFFIX) {
        format!("{head}…{}", CLIENT_ID_SUFFIX.trim_start_matches('.'))
    } else {
        format!("{head}…")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::InMemorySecretStore;

    // Synthetic values only: not a real Google Cloud client.
    const FAKE_ID: &str = "000000000000-synthetictestclient.apps.googleusercontent.com";

    fn desktop_json() -> String {
        format!(
            r#"{{"installed":{{"client_id":"{FAKE_ID}","project_id":"hearth-synthetic","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token","client_secret":"SYNTHETIC-not-a-secret","redirect_uris":["http://localhost"]}}}}"#
        )
    }

    #[test]
    fn parses_desktop_client_json() {
        let client = parse_client_secret_json(&desktop_json()).unwrap();
        assert_eq!(client.client_id, FAKE_ID);
        assert_eq!(
            client.client_secret.as_deref(),
            Some("SYNTHETIC-not-a-secret")
        );
        assert_eq!(client.project_id.as_deref(), Some("hearth-synthetic"));
    }

    #[test]
    fn rejects_web_clients_and_garbage() {
        let web = format!(r#"{{"web":{{"client_id":"{FAKE_ID}"}}}}"#);
        let err = parse_client_secret_json(&web).unwrap_err().to_string();
        assert!(err.contains("Desktop app"));
        assert!(parse_client_secret_json("not json").is_err());
        assert!(parse_client_secret_json("{}").is_err());
        let bad_id = r#"{"installed":{"client_id":"evil.example.com"}}"#;
        assert!(parse_client_secret_json(bad_id).is_err());
    }

    #[test]
    fn validates_pasted_client_id() {
        assert_eq!(
            validate_client_id(&format!("  {FAKE_ID}\n")).unwrap(),
            FAKE_ID
        );
        assert!(validate_client_id("").is_err());
        assert!(validate_client_id(".apps.googleusercontent.com").is_err());
        assert!(validate_client_id("abc.apps.googleusercontent.com.evil.test").is_err());
        assert!(validate_client_id("a b.apps.googleusercontent.com").is_err());
    }

    #[test]
    fn debug_output_redacts_secret_and_masks_id() {
        let client = parse_client_secret_json(&desktop_json()).unwrap();
        let dbg = format!("{client:?}");
        assert!(!dbg.contains("SYNTHETIC-not-a-secret"));
        assert!(!dbg.contains("synthetictestclient"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn keychain_takes_precedence_over_env_fallback() {
        let store = InMemorySecretStore::new();
        let env =
            client_from_parts("111111111111-envclient.apps.googleusercontent.com", None).unwrap();

        let (none, source) = resolve_oauth_client(&store, None);
        assert!(none.is_none());
        assert_eq!(source, GmailOAuthClientSource::None);

        let (from_env, source) = resolve_oauth_client(&store, Some(&env));
        assert_eq!(from_env.unwrap().client_id, env.client_id);
        assert_eq!(source, GmailOAuthClientSource::Env);

        let imported = parse_client_secret_json(&desktop_json()).unwrap();
        save_oauth_client(&store, &imported).unwrap();
        let (resolved, source) = resolve_oauth_client(&store, Some(&env));
        assert_eq!(resolved.unwrap().client_id, FAKE_ID);
        assert_eq!(source, GmailOAuthClientSource::Keychain);

        let status = oauth_client_status(&store, Some(&env));
        assert!(status.configured);
        assert!(status.has_client_secret);
        assert_eq!(
            status.client_id_hint.as_deref(),
            Some("0000…apps.googleusercontent.com")
        );
        let status_json = serde_json::to_string(&status).unwrap();
        assert!(!status_json.contains("SYNTHETIC-not-a-secret"));

        delete_oauth_client(&store).unwrap();
        assert_eq!(
            oauth_client_status(&store, None).source,
            GmailOAuthClientSource::None
        );
    }

    #[test]
    fn corrupt_keychain_entry_is_ignored() {
        let store = InMemorySecretStore::new();
        store
            .set_secret(GMAIL_OAUTH_CLIENT_SECRET_KEY, "{broken")
            .unwrap();
        assert!(load_oauth_client(&store).unwrap().is_none());
    }
}
