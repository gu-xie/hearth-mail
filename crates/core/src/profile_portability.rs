use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::config::{
    normalize_notification_categories, resolve_jev_model, validate_config, AppConfig,
    ClassifierConfig, ClassifierProfileKind, DraftProfileKind, DraftingConfig, LayoutConfig,
    NotificationsConfig, PrivacyConfig, SendingConfig,
};
use crate::error::{HearthError, Result};

/// Current portable settings profile schema version.
pub const PORTABLE_PROFILE_FORMAT_VERSION: u32 = 1;

/// Default filename used when exporting/importing portable settings profiles.
pub const PORTABLE_PROFILE_FILENAME: &str = "hearth-profile.toml";

const DEFAULT_JEV_KEYCHAIN_ITEM: &str = "hearth.jev";

const PORTABLE_PROFILE_HEADER: &str = "\
# Hearth Mail portable settings profile (format v1)\n\
# Includes AI profiles, fallback order, layout, shortcuts, notifications, sending, and privacy settings.\n\
# Zero secrets are included: API keys, OAuth tokens, and app passwords stay solely in macOS Keychain or Windows Credential Manager.\n\n";

/// Secret-bearing field names that are strictly rejected anywhere inside an imported profile.
/// Note: `keychain_item` is an OS secret-store lookup name (never a secret value) and is allowed.
const FORBIDDEN_SECRET_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "secret",
    "secret_key",
    "client_secret",
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "bearer",
    "bearer_token",
    "password",
    "passwd",
    "app_password",
    "private_key",
    "authorization",
    "auth_header",
    "cookie",
    "credential",
    "credentials",
];

/// Portable subset of [`AppConfig`] shared between Macs and Windows PCs.
///
/// Intentionally omits machine-local state (`onboarding`, `window`, `updates`) and never
/// contains credentials or account tokens.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PortableSettingsProfile {
    #[serde(default = "default_profile_format_version")]
    pub profile_format_version: u32,
    #[serde(default)]
    pub classifier: ClassifierConfig,
    #[serde(default)]
    pub drafting: DraftingConfig,
    #[serde(default)]
    pub notifications: NotificationsConfig,
    #[serde(default)]
    pub layout: LayoutConfig,
    #[serde(default)]
    pub sending: SendingConfig,
    #[serde(default)]
    pub privacy: PrivacyConfig,
}

fn default_profile_format_version() -> u32 {
    PORTABLE_PROFILE_FORMAT_VERSION
}

impl PortableSettingsProfile {
    pub fn from_config(config: &AppConfig) -> Self {
        Self {
            profile_format_version: PORTABLE_PROFILE_FORMAT_VERSION,
            classifier: config.classifier.clone(),
            drafting: config.drafting.clone(),
            notifications: config.notifications.clone(),
            layout: config.layout.clone(),
            sending: config.sending.clone(),
            privacy: config.privacy.clone(),
        }
    }
}

/// Summary returned after exporting or importing a portable settings profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfilePortabilitySummary {
    pub profile_format_version: u32,
    pub classifier_profiles: usize,
    pub drafting_profiles: usize,
    pub active_classifier: String,
    pub active_drafting: String,
    /// Deduplicated, sorted OS Keychain / Credential Manager item names referenced by
    /// imported/exported AI profiles (never secret values).
    pub keychain_items_referenced: Vec<String>,
}

/// Result of exporting a portable settings profile as TOML.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportedSettingsProfile {
    pub filename: String,
    pub toml: String,
    pub summary: ProfilePortabilitySummary,
}

/// Collects deduplicated, sorted OS secret-store item names referenced by AI profiles.
pub fn collect_referenced_keychain_items(config: &AppConfig) -> Vec<String> {
    let mut items = BTreeSet::new();

    for profile in config.classifier.profiles.values() {
        if profile.kind == ClassifierProfileKind::Off {
            continue;
        }
        if let Some(item) = profile
            .keychain_item
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            items.insert(item.to_string());
        } else if profile.kind == ClassifierProfileKind::Jev {
            items.insert(DEFAULT_JEV_KEYCHAIN_ITEM.to_string());
        }
    }

    for profile in config.drafting.profiles.values() {
        if profile.kind == DraftProfileKind::Off {
            continue;
        }
        if let Some(item) = profile
            .keychain_item
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            items.insert(item.to_string());
        }
    }

    items.into_iter().collect()
}

/// Exports the portable settings sections of `config` into a human-readable `hearth-profile.toml`
/// string with zero secrets.
pub fn export_settings_profile(config: &AppConfig) -> Result<ExportedSettingsProfile> {
    validate_config(config)?;
    let portable = PortableSettingsProfile::from_config(config);
    let body = toml::to_string_pretty(&portable)
        .map_err(|e| HearthError::Config(format!("failed to serialize portable profile: {e}")))?;

    // Double-check our own output never contains forbidden secret keys.
    reject_secret_fields_in_toml(&body)?;

    let summary = ProfilePortabilitySummary {
        profile_format_version: PORTABLE_PROFILE_FORMAT_VERSION,
        classifier_profiles: portable.classifier.profiles.len(),
        drafting_profiles: portable.drafting.profiles.len(),
        active_classifier: portable.classifier.active.clone(),
        active_drafting: portable.drafting.active.clone(),
        keychain_items_referenced: collect_referenced_keychain_items(config),
    };

    Ok(ExportedSettingsProfile {
        filename: PORTABLE_PROFILE_FILENAME.to_string(),
        toml: format!("{PORTABLE_PROFILE_HEADER}{body}"),
        summary,
    })
}

/// Parses and validates a `hearth-profile.toml` string, rejecting any forbidden secret keys,
/// and merges the portable sections onto `current` while preserving machine-local settings
/// (`onboarding`, `window`, `updates`).
pub fn import_settings_profile(
    current: &AppConfig,
    toml_str: &str,
) -> Result<(AppConfig, ProfilePortabilitySummary)> {
    let trimmed = toml_str.trim();
    if trimmed.is_empty() {
        return Err(HearthError::Config(
            "portable profile is empty; choose a valid hearth-profile.toml file".to_string(),
        ));
    }

    reject_secret_fields_in_toml(trimmed)?;

    let mut portable: PortableSettingsProfile = toml::from_str(trimmed)
        .map_err(|e| HearthError::Config(format!("failed to parse portable profile: {e}")))?;

    if portable.profile_format_version != PORTABLE_PROFILE_FORMAT_VERSION {
        return Err(HearthError::Config(format!(
            "unsupported portable profile_format_version {}; expected {}",
            portable.profile_format_version, PORTABLE_PROFILE_FORMAT_VERSION
        )));
    }

    // Apply the same legacy normalizations used by parse_config.
    for profile in portable.classifier.profiles.values_mut() {
        if profile.kind == ClassifierProfileKind::Jev {
            if let Some(model) = profile.model.as_deref() {
                let resolved = resolve_jev_model(Some(model));
                if resolved != model {
                    profile.model = Some(resolved.to_string());
                }
            }
        }
    }
    portable.notifications.categories =
        normalize_notification_categories(&portable.notifications.categories);

    let merged = AppConfig {
        classifier: portable.classifier,
        drafting: portable.drafting,
        notifications: portable.notifications,
        layout: portable.layout,
        privacy: portable.privacy,
        sending: portable.sending,
        // Preserve machine-local preferences on the destination Mac or Windows PC.
        updates: current.updates.clone(),
        onboarding: current.onboarding.clone(),
        window: current.window.clone(),
        calendar: current.calendar.clone(),
    };

    validate_config(&merged)?;

    let summary = ProfilePortabilitySummary {
        profile_format_version: portable.profile_format_version,
        classifier_profiles: merged.classifier.profiles.len(),
        drafting_profiles: merged.drafting.profiles.len(),
        active_classifier: merged.classifier.active.clone(),
        active_drafting: merged.drafting.active.clone(),
        keychain_items_referenced: collect_referenced_keychain_items(&merged),
    };

    Ok((merged, summary))
}

fn is_forbidden_secret_key(key: &str) -> bool {
    let normalized = key.trim().to_ascii_lowercase();
    if normalized == "keychain_item" {
        return false;
    }
    FORBIDDEN_SECRET_KEYS.contains(&normalized.as_str())
        || normalized.ends_with("_api_key")
        || normalized.ends_with("_secret")
        || normalized.ends_with("_token")
        || normalized.ends_with("_password")
}

fn scan_toml_value_for_secrets(value: &toml::Value, path: &str) -> Result<()> {
    match value {
        toml::Value::Table(table) => {
            for (k, v) in table {
                let next_path = if path.is_empty() {
                    k.clone()
                } else {
                    format!("{path}.{k}")
                };
                if is_forbidden_secret_key(k) {
                    return Err(HearthError::Config(format!(
                        "portable profile contains forbidden secret field '{next_path}'; API keys, tokens, and passwords must stay in OS Keychain / Credential Manager"
                    )));
                }
                scan_toml_value_for_secrets(v, &next_path)?;
            }
        }
        toml::Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                let next_path = format!("{path}[{idx}]");
                scan_toml_value_for_secrets(item, &next_path)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn reject_secret_fields_in_toml(toml_str: &str) -> Result<()> {
    let value: toml::Value = toml::from_str(toml_str)
        .map_err(|e| HearthError::Config(format!("failed to parse portable profile: {e}")))?;
    scan_toml_value_for_secrets(&value, "")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        ClassifierProfile, DarkEmailMode, LayoutDensity, OnboardingConfig, ThemeMode,
        UpdatesConfig, WindowConfig,
    };

    #[test]
    fn export_and_import_round_trip_preserves_portable_and_machine_local_fields() {
        let mut source = AppConfig::default();
        source.classifier.active = "local".to_string();
        source.classifier.fallback = vec!["off".to_string()];
        source.layout.theme = ThemeMode::Dark;
        source.layout.density = LayoutDensity::Compact;
        source.layout.shortcut_map = "superhuman".to_string();
        source.layout.dark_email_mode = DarkEmailMode::Always;
        source.privacy.local_only_mode = true;
        source.privacy.load_remote_images_by_default = false;
        source.sending.delay_seconds = 30;
        source.notifications.enabled = false;
        // Machine-local values on source machine that must NOT overwrite destination machine:
        source.onboarding = OnboardingConfig { completed: false };
        source.updates = UpdatesConfig {
            auto_check: false,
            dismiss_move_to_applications: false,
        };
        source.window = WindowConfig {
            keep_running_in_tray: false,
        };

        let exported = export_settings_profile(&source).expect("export succeeds");
        assert_eq!(exported.filename, PORTABLE_PROFILE_FILENAME);
        assert!(exported.toml.contains("profile_format_version = 1"));
        assert!(exported.toml.contains("Zero secrets are included"));
        assert!(!exported.toml.contains("[onboarding]"));
        assert!(!exported.toml.contains("[updates]"));
        assert!(!exported.toml.contains("[window]"));
        assert!(exported
            .summary
            .keychain_items_referenced
            .contains(&"hearth.jev".to_string()));

        // Destination machine already completed onboarding and has custom window/update settings.
        let destination = AppConfig {
            onboarding: OnboardingConfig { completed: true },
            updates: UpdatesConfig {
                auto_check: true,
                dismiss_move_to_applications: true,
            },
            window: WindowConfig {
                keep_running_in_tray: true,
            },
            ..Default::default()
        };

        let (merged, summary) =
            import_settings_profile(&destination, &exported.toml).expect("import succeeds");

        assert_eq!(merged.classifier, source.classifier);
        assert_eq!(merged.drafting, source.drafting);
        assert_eq!(merged.layout, source.layout);
        assert_eq!(merged.privacy, source.privacy);
        assert_eq!(merged.sending, source.sending);
        assert_eq!(merged.notifications, source.notifications);

        // Machine-local fields preserved from destination:
        assert_eq!(merged.onboarding, destination.onboarding);
        assert_eq!(merged.updates, destination.updates);
        assert_eq!(merged.window, destination.window);

        assert_eq!(summary.active_classifier, "local");
        assert_eq!(
            summary.classifier_profiles,
            source.classifier.profiles.len()
        );
        assert_eq!(summary.drafting_profiles, source.drafting.profiles.len());
    }

    #[test]
    fn import_rejects_plaintext_secret_fields_anywhere_in_toml() {
        let base = AppConfig::default();
        let cases = [
            ("api_key", "[classifier.profiles.local]\nkind = \"jev_compatible\"\nbase_url = \"http://127.0.0.1:11434\"\napi_key = \"sk-fake-123\"\n"),
            ("token", "[privacy]\ntoken = \"ghp_fake\"\n"),
            ("password", "[drafting.profiles.local]\nkind = \"openai_compatible\"\nbase_url = \"http://127.0.0.1:11434/v1\"\npassword = \"hunter2\"\n"),
            ("custom_secret", "custom_secret = \"nope\"\n"),
        ];

        for (label, raw) in cases {
            let err = import_settings_profile(&base, raw)
                .expect_err(&format!("expected secret field '{label}' to be rejected"));
            let msg = err.to_string();
            assert!(
                msg.contains("forbidden secret field"),
                "unexpected error for {label}: {msg}"
            );
        }
    }

    #[test]
    fn import_rejects_unsupported_version_and_empty_input() {
        let base = AppConfig::default();
        let empty_err = import_settings_profile(&base, "   \n").expect_err("empty must fail");
        assert!(empty_err.to_string().contains("empty"));

        let version_err = import_settings_profile(&base, "profile_format_version = 99\n")
            .expect_err("future version must fail");
        assert!(version_err
            .to_string()
            .contains("unsupported portable profile_format_version 99"));
    }

    #[test]
    fn collect_keychain_items_skips_off_profiles_and_deduplicates() {
        let mut cfg = AppConfig::default();
        cfg.classifier.profiles.insert(
            "custom_cloud".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::Logprob,
                base_url: Some("https://api.example.com/v1".to_string()),
                model: Some("mini".to_string()),
                keychain_item: Some("hearth.openai".to_string()),
            },
        );
        cfg.classifier.profiles.insert(
            "disabled_with_item".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::Off,
                base_url: None,
                model: None,
                keychain_item: Some("should.not.appear".to_string()),
            },
        );

        let items = collect_referenced_keychain_items(&cfg);
        assert!(items.contains(&"hearth.jev".to_string()));
        assert!(items.contains(&"hearth.openai".to_string()));
        assert!(!items.contains(&"should.not.appear".to_string()));
    }
}
