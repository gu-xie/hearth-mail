//! Official Hearth Mail Google OAuth desktop client configuration and release gating.
//!
//! Hearth Mail uses a single build-time embedded official Google OAuth "Desktop app" client
//! (`HEARTH_GOOGLE_CLIENT_ID` / `HEARTH_GOOGLE_CLIENT_SECRET`). Bring-your-own (BYO) Google OAuth
//! credentials are no longer accepted or configured by end users; only legacy migration helpers
//! remain to detect and clean up pre-existing BYO tokens and `hearth.gmail.oauth_client`.

use std::fmt;

use hearth_core::{Result, SecretStore};
use serde::{Deserialize, Serialize};

/// Legacy `SecretStore` key that previously stored a user-imported BYO Gmail OAuth client.
/// Retained strictly so migration and account removal can delete obsolete custom credentials.
pub const LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY: &str = "hearth.gmail.oauth_client";

/// Build-time environment variable for the embedded official Hearth Google OAuth Client ID.
pub const HEARTH_GOOGLE_CLIENT_ID_ENV: &str = "HEARTH_GOOGLE_CLIENT_ID";

/// Build-time environment variable for the embedded official Hearth Google OAuth Client Secret.
pub const HEARTH_GOOGLE_CLIENT_SECRET_ENV: &str = "HEARTH_GOOGLE_CLIENT_SECRET";

/// Build-time environment variable controlling whether new Google Calendar OAuth connections
/// are enabled (`"1"` or `"true"` enables; `"0"` or `"false"` disables).
///
/// Defaults to `true` in debug/test builds and [`GOOGLE_CALENDAR_OAUTH_ENABLED_IN_RELEASE`]
/// (`true`) in release builds. Set to `"0"` or `"false"` at build time to disable new connections.
pub const HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH_ENV: &str = "HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH";

/// Centralized release toggle for new Google Calendar OAuth authorizations.
///
/// Enabled by default so users can connect optional Google Calendar sync in release builds;
/// override with `HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH=0` at build time if a build should gate it.
pub const GOOGLE_CALENDAR_OAUTH_ENABLED_IN_RELEASE: bool = true;

/// User-facing reconnect notice applied during migration of legacy BYO Google OAuth accounts.
pub const LEGACY_BYO_RECONNECT_MESSAGE: &str = "Hearth Mail has simplified Google sign-in. Please reconnect your Google account to continue syncing. Your existing mail and settings will remain on this device.";

const CLIENT_ID_SUFFIX: &str = ".apps.googleusercontent.com";

fn default_true() -> bool {
    true
}

/// Official Google OAuth client credentials. `Debug` never prints the secret or full ID.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GmailOAuthClient {
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
}

impl fmt::Debug for GmailOAuthClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GmailOAuthClient")
            .field("client_id", &mask_client_id(&self.client_id))
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// Legacy-only token issuer tag retained strictly to detect pre-existing bring-your-own (BYO)
/// tokens serialized before official-client standardization.
///
/// Tokens stored without a `client_kind` field default to [`Self::BringYourOwn`] so they are
/// never refreshed against the official Hearth Mail Google OAuth client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyOAuthClientKind {
    Hearth,
    #[default]
    BringYourOwn,
}

impl LegacyOAuthClientKind {
    /// Returns `true` for tokens issued by Hearth Mail's official Google OAuth client.
    pub fn is_official(self) -> bool {
        matches!(self, Self::Hearth)
    }

    /// Returns `true` for legacy BYO tokens that cannot be refreshed with the official client.
    pub fn is_legacy_byo(self) -> bool {
        matches!(self, Self::BringYourOwn)
    }
}

/// Non-secret availability summary for Hearth Mail's official Google OAuth integration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GmailOAuthClientStatus {
    /// True only when an embedded official Hearth Google OAuth client is compiled in / configured.
    pub hearth_oauth_available: bool,
    /// True when new Google Calendar OAuth connections are enabled in this build.
    #[serde(default = "default_true")]
    pub google_calendar_oauth_enabled: bool,
}

/// Removes the legacy Keychain-stored custom Google OAuth client, if present.
pub fn delete_legacy_oauth_client(secrets: &dyn SecretStore) -> Result<()> {
    secrets.delete_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY)
}

/// Parses build-time embedded Hearth Google OAuth client credentials.
///
/// Empty or whitespace-only `client_id` returns `None` (never panics or errors).
/// Empty or whitespace-only `client_secret` maps to `None`.
pub fn parse_embedded_oauth_client(
    client_id: Option<&str>,
    client_secret: Option<&str>,
) -> Option<GmailOAuthClient> {
    let id = client_id.map(str::trim).filter(|s| !s.is_empty())?;
    let secret = client_secret
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    Some(GmailOAuthClient {
        client_id: id.to_string(),
        client_secret: secret,
    })
}

/// Returns the compile-time embedded Hearth Google OAuth client when
/// `HEARTH_GOOGLE_CLIENT_ID` was set to a non-empty value at build time.
pub fn embedded_hearth_oauth_client() -> Option<GmailOAuthClient> {
    parse_embedded_oauth_client(
        option_env!("HEARTH_GOOGLE_CLIENT_ID"),
        option_env!("HEARTH_GOOGLE_CLIENT_SECRET"),
    )
}

/// Resolves whether new Google Calendar OAuth authorizations are enabled given an optional
/// build-time env override and whether this is a debug/test build.
pub fn parse_google_calendar_oauth_enabled(
    env_override: Option<&str>,
    is_debug_or_test: bool,
) -> bool {
    match env_override.map(str::trim) {
        Some(v) if v.eq_ignore_ascii_case("1") || v.eq_ignore_ascii_case("true") => true,
        Some(v) if v.eq_ignore_ascii_case("0") || v.eq_ignore_ascii_case("false") => false,
        _ => is_debug_or_test || GOOGLE_CALENDAR_OAUTH_ENABLED_IN_RELEASE,
    }
}

/// Returns `true` when new Google Calendar OAuth authorizations are enabled in this build.
pub fn is_google_calendar_oauth_enabled() -> bool {
    parse_google_calendar_oauth_enabled(
        option_env!("HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH"),
        cfg!(any(debug_assertions, test)),
    )
}

/// Non-secret availability summary for the UI.
pub fn oauth_client_status(
    hearth_client: Option<&GmailOAuthClient>,
    google_calendar_oauth_enabled: bool,
) -> GmailOAuthClientStatus {
    let hearth_oauth_available = hearth_client
        .filter(|c| !c.client_id.trim().is_empty())
        .is_some();
    GmailOAuthClientStatus {
        hearth_oauth_available,
        google_calendar_oauth_enabled,
    }
}

/// Masks a Client ID for logs/Debug output: first 4 characters + `…` + the Google suffix.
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

    #[test]
    fn debug_output_redacts_secret_and_masks_id() {
        let client = GmailOAuthClient {
            client_id: FAKE_ID.to_string(),
            client_secret: Some("SYNTHETIC-not-a-secret".to_string()),
        };
        let dbg = format!("{client:?}");
        assert!(!dbg.contains("SYNTHETIC-not-a-secret"));
        assert!(!dbg.contains("synthetictestclient"));
        assert!(dbg.contains("[REDACTED]"));
        assert!(dbg.contains("0000…apps.googleusercontent.com"));
    }

    #[test]
    fn parse_embedded_oauth_client_handles_empty_id_only_and_secret() {
        assert_eq!(parse_embedded_oauth_client(None, None), None);
        assert_eq!(parse_embedded_oauth_client(Some(""), None), None);
        assert_eq!(
            parse_embedded_oauth_client(Some("   \t\n "), Some("SYNTHETIC-secret")),
            None
        );

        let id_only = parse_embedded_oauth_client(Some(&format!("  {FAKE_ID}  ")), None).unwrap();
        assert_eq!(id_only.client_id, FAKE_ID);
        assert_eq!(id_only.client_secret, None);

        let empty_secret = parse_embedded_oauth_client(Some(FAKE_ID), Some("   ")).unwrap();
        assert_eq!(empty_secret.client_id, FAKE_ID);
        assert_eq!(empty_secret.client_secret, None);

        let with_secret =
            parse_embedded_oauth_client(Some(FAKE_ID), Some("  SYNTHETIC-hearth-secret  "))
                .unwrap();
        assert_eq!(with_secret.client_id, FAKE_ID);
        assert_eq!(
            with_secret.client_secret.as_deref(),
            Some("SYNTHETIC-hearth-secret")
        );
    }

    #[test]
    fn oauth_client_status_reflects_official_availability_and_calendar_gate() {
        let none = oauth_client_status(None, false);
        assert!(!none.hearth_oauth_available);
        assert!(!none.google_calendar_oauth_enabled);

        let hearth = parse_embedded_oauth_client(Some(FAKE_ID), Some("SYNTHETIC-secret")).unwrap();
        let enabled = oauth_client_status(Some(&hearth), true);
        assert!(enabled.hearth_oauth_available);
        assert!(enabled.google_calendar_oauth_enabled);

        let blank = GmailOAuthClient {
            client_id: "   ".to_string(),
            client_secret: None,
        };
        assert!(!oauth_client_status(Some(&blank), true).hearth_oauth_available);
    }

    #[test]
    fn calendar_oauth_release_gate_defaults_and_overrides() {
        // Release default is enabled; explicit "0"/"false" still disables it.
        const { assert!(GOOGLE_CALENDAR_OAUTH_ENABLED_IN_RELEASE) };
        assert!(parse_google_calendar_oauth_enabled(None, false));
        assert!(parse_google_calendar_oauth_enabled(Some(""), false));
        assert!(parse_google_calendar_oauth_enabled(Some("   "), false));
        assert!(!parse_google_calendar_oauth_enabled(Some("0"), false));
        assert!(!parse_google_calendar_oauth_enabled(Some("false"), false));
        assert!(parse_google_calendar_oauth_enabled(Some("1"), false));
        assert!(parse_google_calendar_oauth_enabled(Some("true"), false));
        assert!(parse_google_calendar_oauth_enabled(Some(" TRUE "), false));

        // Debug/test default is enabled, and explicit false still disables it.
        assert!(parse_google_calendar_oauth_enabled(None, true));
        assert!(!parse_google_calendar_oauth_enabled(Some("0"), true));
        assert!(!parse_google_calendar_oauth_enabled(Some("false"), true));
    }

    #[test]
    fn legacy_client_kind_serde_and_default_preserve_migration_detection() {
        assert_eq!(
            LegacyOAuthClientKind::default(),
            LegacyOAuthClientKind::BringYourOwn
        );
        assert!(LegacyOAuthClientKind::Hearth.is_official());
        assert!(!LegacyOAuthClientKind::Hearth.is_legacy_byo());
        assert!(LegacyOAuthClientKind::BringYourOwn.is_legacy_byo());
        assert_eq!(
            serde_json::to_string(&LegacyOAuthClientKind::Hearth).unwrap(),
            "\"hearth\""
        );
        assert_eq!(
            serde_json::from_str::<LegacyOAuthClientKind>("\"hearth\"").unwrap(),
            LegacyOAuthClientKind::Hearth
        );
        assert_eq!(
            serde_json::from_str::<LegacyOAuthClientKind>("\"bring_your_own\"").unwrap(),
            LegacyOAuthClientKind::BringYourOwn
        );
    }

    #[test]
    fn delete_legacy_oauth_client_removes_secret() {
        let store = InMemorySecretStore::new();
        store
            .set_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY, "{}")
            .unwrap();
        assert!(store
            .has_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY)
            .unwrap());
        delete_legacy_oauth_client(&store).unwrap();
        assert!(!store
            .has_secret(LEGACY_GMAIL_OAUTH_CLIENT_SECRET_KEY)
            .unwrap());
    }
}
