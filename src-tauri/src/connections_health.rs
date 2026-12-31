//! Settings → Accounts & Connections health bar: one local, offline snapshot of every mail
//! account's Keychain token and sync freshness, the Gmail OAuth client, and the active AI
//! endpoints with their privacy badges. Building it makes no network calls; the UI runs the live
//! AI check separately (`check_classifier_health`) when the user asks.

use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use hearth_core::{
    classifier_profile_privacy_badge, draft_profile_privacy_badge, imap_password_secret_key,
    Account, AccountTabSource, AppConfig, ImapAccountConfig, ImapPreset, MailProviderKind,
    PrivacyBadge, SecretStore,
};
use hearth_mail_gmail::oauth::load_tokens;
use hearth_mail_gmail::{
    token_secret_key, GmailOAuthClientStatus, LEGACY_BYO_RECONNECT_MESSAGE,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::events::SyncActionReason;
use crate::state::AppState;

/// Name the first Gmail sign-in build saved when the profile lookup failed. Such accounts can't
/// be matched by a later sign-in, so the health view asks the user to remove and reconnect them.
pub const LEGACY_PLACEHOLDER_EMAIL: &str = "Gmail account";

/// A sync older than this is shown as stale (the scheduler syncs every ~10–45 s while open).
pub const STALE_SYNC_AFTER_MINUTES: i64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenHealth {
    /// Access token present and not expired.
    Valid,
    /// Access token expired but a refresh token is stored; renewed on the next request.
    Refreshable,
    /// Expired with no refresh token: sign in again.
    Expired,
    /// Stored IMAP app password was rejected or revoked: reconnect with a new app password.
    ReconnectRequired,
    /// No tokens in Keychain: sign in again.
    Missing,
    /// Synthetic demo account (`HEARTH_DEMO_MODE`).
    Demo,
    /// Provider without Keychain tokens yet (Outlook is not wired up).
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncHealth {
    Never,
    Recent,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountHealth {
    pub account_id: String,
    pub email: String,
    pub provider: MailProviderKind,
    pub token: TokenHealth,
    pub token_expires_at: Option<DateTime<Utc>>,
    pub sync: SyncHealth,
    pub last_sync_at: Option<DateTime<Utc>>,
    /// Saved without a real mailbox address (legacy placeholder).
    pub address_unknown: bool,
    pub needs_attention: bool,
    /// One short sentence for the UI.
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imap_preset: Option<ImapPreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imap_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smtp_host: Option<String>,
    #[serde(default)]
    pub reconnect_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconnect_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_source: Option<AccountTabSource>,
    #[serde(default)]
    pub needs_user_action: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_reason: Option<SyncActionReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_failed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub pending_ops_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiDomain {
    Classification,
    Drafting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiEndpointHealth {
    pub domain: AiDomain,
    pub profile_id: String,
    /// Profile kind as written in config.toml (`jev_compatible`, `openai_compatible`, `off`, …).
    pub kind: String,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub badge: Option<PrivacyBadge>,
    pub off: bool,
    /// Cloud endpoint while `privacy.local_only_mode` is on: requests will be refused.
    pub blocked_by_local_only: bool,
    pub keychain_item: Option<String>,
    /// Whether the profile's Keychain item has a value (None when it needs no key).
    pub has_secret: Option<bool>,
    pub needs_attention: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectionsHealth {
    pub accounts: Vec<AccountHealth>,
    pub gmail_client: GmailOAuthClientStatus,
    pub classifier: Option<AiEndpointHealth>,
    pub drafting: Option<AiEndpointHealth>,
    pub demo_mode: bool,
    pub checked_at: DateTime<Utc>,
}

pub fn token_health(
    secrets: &dyn SecretStore,
    account: &Account,
    demo_mode: bool,
    now: DateTime<Utc>,
) -> (TokenHealth, Option<DateTime<Utc>>) {
    token_health_with_imap(secrets, account, None, demo_mode, now)
}

pub fn token_health_with_imap(
    secrets: &dyn SecretStore,
    account: &Account,
    imap_cfg: Option<&ImapAccountConfig>,
    demo_mode: bool,
    now: DateTime<Utc>,
) -> (TokenHealth, Option<DateTime<Utc>>) {
    let (health, expires_at, _) =
        token_health_snapshot(secrets, account, imap_cfg, false, demo_mode, now);
    (health, expires_at)
}

fn token_health_snapshot(
    secrets: &dyn SecretStore,
    account: &Account,
    imap_cfg: Option<&ImapAccountConfig>,
    account_reconnect_required: bool,
    demo_mode: bool,
    now: DateTime<Utc>,
) -> (TokenHealth, Option<DateTime<Utc>>, bool) {
    if demo_mode {
        return (TokenHealth::Demo, None, false);
    }
    match account.provider {
        MailProviderKind::Outlook => (TokenHealth::Unsupported, None, false),
        MailProviderKind::Imap => {
            if imap_cfg.is_some_and(|c| c.reconnect_required) {
                return (TokenHealth::ReconnectRequired, None, false);
            }
            let has_pw = secrets
                .get_secret(&imap_password_secret_key(&account.id))
                .ok()
                .flatten()
                .is_some_and(|v| !v.trim().is_empty());
            if has_pw {
                (TokenHealth::Valid, None, false)
            } else {
                (TokenHealth::Missing, None, false)
            }
        }
        MailProviderKind::Gmail => {
            let has_secret = secrets
                .has_secret(&token_secret_key(&account.id))
                .unwrap_or(false);
            let loaded = if has_secret {
                load_tokens(secrets, &account.id).ok()
            } else {
                None
            };
            let is_legacy_byo = loaded.as_ref().is_some_and(|t| t.is_legacy_byo());
            if is_legacy_byo || account_reconnect_required {
                return (
                    TokenHealth::ReconnectRequired,
                    loaded.as_ref().and_then(|t| t.expires_at),
                    is_legacy_byo,
                );
            }
            let Some(tokens) = loaded else {
                return (TokenHealth::Missing, None, false);
            };
            let expired = tokens.expires_at.is_some_and(|at| at <= now);
            let health = match (expired, tokens.refresh_token.is_some()) {
                (false, _) => TokenHealth::Valid,
                (true, true) => TokenHealth::Refreshable,
                (true, false) => TokenHealth::Expired,
            };
            (health, tokens.expires_at, false)
        }
    }
}

pub fn sync_health(last_sync_at: Option<DateTime<Utc>>, now: DateTime<Utc>) -> SyncHealth {
    match last_sync_at {
        None => SyncHealth::Never,
        Some(at) if now - at <= Duration::minutes(STALE_SYNC_AFTER_MINUTES) => SyncHealth::Recent,
        Some(_) => SyncHealth::Stale,
    }
}

pub fn account_health(
    secrets: &dyn SecretStore,
    account: &Account,
    demo_mode: bool,
    now: DateTime<Utc>,
) -> AccountHealth {
    account_health_with_imap(secrets, account, None, demo_mode, now)
}

pub fn account_health_with_imap(
    secrets: &dyn SecretStore,
    account: &Account,
    imap_cfg: Option<&ImapAccountConfig>,
    demo_mode: bool,
    now: DateTime<Utc>,
) -> AccountHealth {
    account_health_with_reconnect(secrets, account, imap_cfg, None, demo_mode, now)
}

pub fn account_health_with_reconnect(
    secrets: &dyn SecretStore,
    account: &Account,
    imap_cfg: Option<&ImapAccountConfig>,
    account_reconnect: Option<(bool, Option<String>)>,
    demo_mode: bool,
    now: DateTime<Utc>,
) -> AccountHealth {
    let (gmail_reconnect_flag, gmail_reconnect_reason) = account_reconnect.unwrap_or((false, None));
    let (token, token_expires_at, is_legacy_byo) = token_health_snapshot(
        secrets,
        account,
        imap_cfg,
        gmail_reconnect_flag,
        demo_mode,
        now,
    );
    let sync = sync_health(account.last_sync_at, now);
    let address_unknown =
        account.email.trim().is_empty() || account.email == LEGACY_PLACEHOLDER_EMAIL;
    let token_bad = matches!(
        token,
        TokenHealth::Missing | TokenHealth::Expired | TokenHealth::ReconnectRequired
    );
    let reconnect_required = !demo_mode
        && match account.provider {
            MailProviderKind::Imap => {
                matches!(token, TokenHealth::ReconnectRequired | TokenHealth::Missing)
            }
            MailProviderKind::Gmail => {
                gmail_reconnect_flag
                    || matches!(
                        token,
                        TokenHealth::ReconnectRequired | TokenHealth::Expired | TokenHealth::Missing
                    )
            }
            MailProviderKind::Outlook => false,
        };
    let reconnect_reason = if reconnect_required {
        match account.provider {
            MailProviderKind::Imap => imap_cfg.and_then(|c| c.reconnect_reason.clone()),
            MailProviderKind::Gmail => gmail_reconnect_reason.or_else(|| {
                is_legacy_byo.then(|| LEGACY_BYO_RECONNECT_MESSAGE.to_string())
            }),
            MailProviderKind::Outlook => None,
        }
    } else {
        None
    };
    let detail = if address_unknown {
        "Saved without its Gmail address, so a new sign-in can't update it. Disconnect it and connect Gmail again.".to_string()
    } else if account.provider == MailProviderKind::Imap && token == TokenHealth::ReconnectRequired
    {
        reconnect_reason.clone().unwrap_or_else(|| {
            "App password was rejected or revoked. Reconnect with a new app password.".to_string()
        })
    } else if account.provider == MailProviderKind::Imap && token == TokenHealth::Missing {
        "No app password found in Keychain. Reconnect with a new app password.".to_string()
    } else if account.provider == MailProviderKind::Gmail && token == TokenHealth::ReconnectRequired
    {
        reconnect_reason.clone().unwrap_or_else(|| {
            "Google sign-in expired or was revoked. Reconnect Gmail to resume syncing."
                .to_string()
        })
    } else if token_bad {
        "Signed out: the Keychain has no usable token. Connect Gmail again with this address."
            .to_string()
    } else {
        match sync {
            SyncHealth::Never => "Connected. Waiting for the first sync.".to_string(),
            SyncHealth::Recent => "Connected and syncing.".to_string(),
            SyncHealth::Stale => "Connected, but the last sync is over 30 minutes old.".to_string(),
        }
    };
    AccountHealth {
        account_id: account.id.clone(),
        email: account.email.clone(),
        provider: account.provider,
        token,
        token_expires_at,
        sync,
        last_sync_at: account.last_sync_at,
        address_unknown,
        needs_attention: address_unknown || token_bad,
        detail,
        imap_preset: imap_cfg.map(|c| c.preset),
        imap_host: imap_cfg.map(|c| c.imap_host.clone()),
        smtp_host: imap_cfg.map(|c| c.smtp_host.clone()),
        reconnect_required,
        reconnect_reason,
        tab_source: None,
        needs_user_action: reconnect_required,
        action_reason: reconnect_required.then_some(SyncActionReason::AuthReconnectRequired),
        first_failed_at: None,
        pending_ops_count: 0,
    }
}

fn keychain_status(
    secrets: &dyn SecretStore,
    item: Option<&String>,
) -> (Option<String>, Option<bool>) {
    match item.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(key) => {
            let present = secrets
                .get_secret(key)
                .ok()
                .flatten()
                .is_some_and(|val| !val.trim().is_empty());
            (Some(key.to_string()), Some(present))
        }
        None => (None, None),
    }
}

fn kind_name<T: Serialize>(kind: &T) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
fn endpoint_health(
    domain: AiDomain,
    profile_id: &str,
    kind: String,
    off: bool,
    base_url: Option<String>,
    model: Option<String>,
    badge: Option<PrivacyBadge>,
    local_only: bool,
    keychain: (Option<String>, Option<bool>),
) -> AiEndpointHealth {
    let (keychain_item, has_secret) = keychain;
    let is_cloud = badge.as_ref().is_some_and(|b| b.is_cloud);
    let blocked_by_local_only = local_only && is_cloud;
    let missing_key = !off && (kind == "jev" || is_cloud) && has_secret != Some(true);
    let what = match domain {
        AiDomain::Classification => "sorting",
        AiDomain::Drafting => "drafting",
    };
    let detail = if off {
        format!("AI {what} is off.")
    } else if blocked_by_local_only {
        "Cloud endpoint blocked by local-only mode.".to_string()
    } else if missing_key {
        match keychain_item.as_deref() {
            Some(item) => format!(
                "Inactive until you enter your own API key (Keychain: {item})."
            ),
            None => "Inactive until you enter your own API key.".to_string(),
        }
    } else {
        badge
            .as_ref()
            .map(|b| b.label.clone())
            .unwrap_or_else(|| "Invalid endpoint URL.".to_string())
    };
    AiEndpointHealth {
        domain,
        profile_id: profile_id.to_string(),
        kind,
        base_url,
        model,
        needs_attention: !off && (blocked_by_local_only || missing_key || badge.is_none()),
        badge,
        off,
        blocked_by_local_only,
        keychain_item,
        has_secret,
        detail,
    }
}

pub fn classifier_health(
    config: &AppConfig,
    secrets: &dyn SecretStore,
) -> Option<AiEndpointHealth> {
    let id = &config.classifier.active;
    let profile = config.classifier.profiles.get(id)?;
    let kind = kind_name(&profile.kind);
    Some(endpoint_health(
        AiDomain::Classification,
        id,
        kind.clone(),
        kind == "off",
        profile.base_url.clone(),
        profile.model.clone(),
        classifier_profile_privacy_badge(profile).ok(),
        config.privacy.local_only_mode,
        keychain_status(secrets, profile.keychain_item.as_ref()),
    ))
}

pub fn drafting_health(config: &AppConfig, secrets: &dyn SecretStore) -> Option<AiEndpointHealth> {
    let id = &config.drafting.active;
    let profile = config.drafting.profiles.get(id)?;
    let kind = kind_name(&profile.kind);
    Some(endpoint_health(
        AiDomain::Drafting,
        id,
        kind.clone(),
        kind == "off",
        profile.base_url.clone(),
        profile.model.clone(),
        draft_profile_privacy_badge(profile).ok(),
        config.privacy.local_only_mode,
        keychain_status(secrets, profile.keychain_item.as_ref()),
    ))
}

pub fn build_connections_health(
    state: &AppState,
    now: DateTime<Utc>,
) -> Result<ConnectionsHealth, String> {
    let config = state.read_config()?;
    let imap_configs: HashMap<String, ImapAccountConfig> = state
        .db
        .list_imap_account_configs()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|cfg| (cfg.account_id.clone(), cfg))
        .collect();
    let reconnect_states: HashMap<String, (bool, Option<String>)> = state
        .db
        .list_account_reconnect_states()
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect();
    let tab_sources = state
        .db
        .list_account_tab_sources()
        .map_err(|e| e.to_string())?;
    let sync_health_by_id: HashMap<String, crate::events::AccountSyncHealth> = state
        .build_all_account_sync_health(now)
        .unwrap_or_default()
        .into_iter()
        .map(|h| (h.account_id.clone(), h))
        .collect();
    let accounts = state
        .db
        .list_accounts()
        .map_err(|e| e.to_string())?
        .iter()
        .map(|a| {
            let mut h = account_health_with_reconnect(
                state.secrets.as_ref(),
                a,
                imap_configs.get(&a.id),
                reconnect_states.get(&a.id).cloned(),
                state.demo_mode,
                now,
            );
            h.tab_source = Some(tab_sources.get(&a.id).copied().unwrap_or_default());
            if let Some(live) = sync_health_by_id.get(&a.id) {
                h.pending_ops_count = live.pending_ops_count;
                h.first_failed_at = live.first_failed_at;
                if live.needs_user_action && !h.needs_user_action {
                    h.needs_user_action = true;
                    h.action_reason = live.action_reason;
                    h.needs_attention = true;
                    if live.action_reason == Some(SyncActionReason::RetryExhausted) {
                        h.detail =
                            "Sync paused after over an hour of failed retries. Retry or reconnect."
                                .to_string();
                    }
                }
            }
            h
        })
        .collect();
    Ok(ConnectionsHealth {
        accounts,
        gmail_client: state.gmail_provider.oauth_client_status(),
        classifier: classifier_health(&config, state.secrets.as_ref()),
        drafting: drafting_health(&config, state.secrets.as_ref()),
        demo_mode: state.demo_mode,
        checked_at: now,
    })
}

/// Offline snapshot for the Accounts & Connections health bar (no network calls).
#[tauri::command]
pub async fn get_connections_health(
    state: State<'_, AppState>,
) -> Result<ConnectionsHealth, String> {
    state.ensure_storage_ready()?;
    build_connections_health(&state, Utc::now())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::{InMemorySecretStore, PrivacyScope};
    use hearth_mail_gmail::oauth::{save_tokens, OAuthTokens};
    use std::sync::Arc;

    fn now() -> DateTime<Utc> {
        "2026-12-14T20:00:00Z".parse().unwrap()
    }

    fn gmail_account(id: &str, email: &str, last_sync_mins_ago: Option<i64>) -> Account {
        Account {
            id: id.to_string(),
            provider: MailProviderKind::Gmail,
            email: email.to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: last_sync_mins_ago.map(|m| now() - Duration::minutes(m)),
            created_at: now(),
            updated_at: now(),
        }
    }

    fn tokens(expires_in_mins: i64, refresh: bool) -> OAuthTokens {
        OAuthTokens {
            access_token: "synthetic-access".to_string(),
            refresh_token: refresh.then(|| "synthetic-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: Some(now() + Duration::minutes(expires_in_mins)),
            client_kind: hearth_mail_gmail::LegacyOAuthClientKind::Hearth,
        }
    }

    #[test]
    fn classifies_token_states() {
        let secrets = InMemorySecretStore::new();
        let a = gmail_account("acc-a", "a@synthetic.example", Some(1));
        assert_eq!(
            token_health(&secrets, &a, false, now()).0,
            TokenHealth::Missing
        );
        assert_eq!(token_health(&secrets, &a, true, now()).0, TokenHealth::Demo);

        save_tokens(&secrets, "acc-a", &tokens(30, true)).unwrap();
        assert_eq!(
            token_health(&secrets, &a, false, now()).0,
            TokenHealth::Valid
        );
        save_tokens(&secrets, "acc-a", &tokens(-5, true)).unwrap();
        assert_eq!(
            token_health(&secrets, &a, false, now()).0,
            TokenHealth::Refreshable
        );
        save_tokens(&secrets, "acc-a", &tokens(-5, false)).unwrap();
        assert_eq!(
            token_health(&secrets, &a, false, now()).0,
            TokenHealth::Expired
        );

        let mut outlook = a.clone();
        outlook.provider = MailProviderKind::Outlook;
        assert_eq!(
            token_health(&secrets, &outlook, false, now()).0,
            TokenHealth::Unsupported
        );
    }

    #[test]
    fn classifies_sync_freshness() {
        assert_eq!(sync_health(None, now()), SyncHealth::Never);
        assert_eq!(
            sync_health(Some(now() - Duration::minutes(2)), now()),
            SyncHealth::Recent
        );
        assert_eq!(
            sync_health(Some(now() - Duration::minutes(31)), now()),
            SyncHealth::Stale
        );
    }

    #[test]
    fn flags_placeholder_and_signed_out_accounts() {
        let secrets = InMemorySecretStore::new();
        save_tokens(&secrets, "acc-ok", &tokens(-5, true)).unwrap();
        save_tokens(&secrets, "acc-legacy", &tokens(30, true)).unwrap();

        let ok = account_health(
            &secrets,
            &gmail_account("acc-ok", "ok@synthetic.example", Some(3)),
            false,
            now(),
        );
        assert!(!ok.needs_attention);
        assert_eq!(ok.token, TokenHealth::Refreshable);
        assert_eq!(ok.detail, "Connected and syncing.");

        let legacy = account_health(
            &secrets,
            &gmail_account("acc-legacy", LEGACY_PLACEHOLDER_EMAIL, None),
            false,
            now(),
        );
        assert!(legacy.address_unknown && legacy.needs_attention);
        assert!(legacy.detail.contains("Disconnect it"));

        let signed_out = account_health(
            &secrets,
            &gmail_account("acc-gone", "gone@synthetic.example", Some(90)),
            false,
            now(),
        );
        assert_eq!(signed_out.token, TokenHealth::Missing);
        assert_eq!(signed_out.sync, SyncHealth::Stale);
        assert!(signed_out.needs_attention);
        assert!(signed_out.detail.contains("Connect Gmail again"));
    }

    #[test]
    fn reports_ai_endpoints_with_badges_keys_and_local_only() {
        let secrets = InMemorySecretStore::new();
        let mut config = AppConfig::default();

        let default_clf = classifier_health(&config, &secrets).unwrap();
        assert_eq!(default_clf.profile_id, "off");
        assert!(default_clf.off);
        assert!(!default_clf.needs_attention);

        config.classifier.active = "local".to_string();
        let local = classifier_health(&config, &secrets).unwrap();
        assert_eq!(local.profile_id, "local");
        assert_eq!(local.kind, "jev_compatible");
        assert_eq!(local.badge.as_ref().unwrap().scope, PrivacyScope::OnThisMac);
        assert!(!local.needs_attention);
        assert_eq!(local.has_secret, None);

        let drafting = drafting_health(&config, &secrets).unwrap();
        assert!(drafting.off);
        assert_eq!(drafting.detail, "AI drafting is off.");

        config.classifier.active = "jev".to_string();
        let jev = classifier_health(&config, &secrets).unwrap();
        assert_eq!(jev.has_secret, Some(false));
        assert!(jev.needs_attention);
        assert!(jev.detail.contains("hearth.jev"));
        assert!(jev.detail.contains("API key"));

        // Whitespace-only secret still counts as missing for cloud providers.
        secrets.set_secret("hearth.jev", "   ").unwrap();
        let jev_blank = classifier_health(&config, &secrets).unwrap();
        assert_eq!(jev_blank.has_secret, Some(false));
        assert!(jev_blank.needs_attention);

        // Any cloud drafting profile without a keychain item or key must also require the user's API key.
        config.drafting.profiles.insert(
            "cloud-openai".to_string(),
            hearth_core::DraftProfile {
                kind: hearth_core::DraftProfileKind::OpenaiCompatible,
                base_url: Some("https://api.openai.com/v1".to_string()),
                model: Some("gpt-4o-mini".to_string()),
                keychain_item: None,
            },
        );
        config.drafting.active = "cloud-openai".to_string();
        let cloud_draft = drafting_health(&config, &secrets).unwrap();
        assert!(cloud_draft.needs_attention);
        assert!(cloud_draft.detail.contains("API key"));

        secrets.set_secret("hearth.jev", "synthetic-key").unwrap();
        config.privacy.local_only_mode = true;
        let blocked = classifier_health(&config, &secrets).unwrap();
        assert!(blocked.blocked_by_local_only && blocked.needs_attention);

        config.privacy.local_only_mode = false;
        assert!(
            !classifier_health(&config, &secrets)
                .unwrap()
                .needs_attention
        );
    }

    #[test]
    fn builds_a_snapshot_from_app_state_without_network() {
        let dir = std::env::temp_dir().join(format!("hearth-health-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        crate::storage::upsert_account(
            &state.db,
            &gmail_account("acc-1", "one@synthetic.example", Some(1)),
        )
        .unwrap();
        save_tokens(secrets.as_ref(), "acc-1", &tokens(30, true)).unwrap();

        let health = build_connections_health(&state, now()).unwrap();
        assert_eq!(health.accounts.len(), 1);
        assert_eq!(health.accounts[0].token, TokenHealth::Valid);
        assert!(!health.demo_mode);
        assert_eq!(health.classifier.unwrap().profile_id, "off");
        assert!(state.db.list_network_log(10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reports_imap_account_health_valid_missing_and_reconnect_required() {
        let dir = std::env::temp_dir().join(format!("hearth-imap-health-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));

        let imap_acc = Account {
            id: "acc-imap-1".to_string(),
            provider: MailProviderKind::Imap,
            email: "sam@synthetic.example".to_string(),
            display_name: Some("Sam".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: Some(now() - Duration::minutes(1)),
            created_at: now(),
            updated_at: now(),
        };
        crate::storage::upsert_account(&state.db, &imap_acc).unwrap();
        let cfg = ImapAccountConfig {
            account_id: "acc-imap-1".to_string(),
            preset: ImapPreset::Fastmail,
            imap_host: "imap.fastmail.com".to_string(),
            imap_port: 993,
            imap_tls_mode: hearth_core::ImapTlsMode::Tls,
            smtp_host: "smtp.fastmail.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: hearth_core::ImapTlsMode::Tls,
            username: "sam@synthetic.example".to_string(),
            reconnect_required: false,
            reconnect_reason: None,
            failed_auth_timestamps: vec![],
            updated_at: now(),
        };
        state.db.upsert_imap_account_config(&cfg).unwrap();

        // Missing password in Keychain -> TokenHealth::Missing + reconnect_required.
        let missing = build_connections_health(&state, now()).unwrap();
        assert_eq!(missing.accounts[0].token, TokenHealth::Missing);
        assert!(missing.accounts[0].reconnect_required);
        assert!(missing.accounts[0].needs_attention);
        assert_eq!(missing.accounts[0].imap_preset, Some(ImapPreset::Fastmail));
        assert_eq!(missing.accounts[0].imap_host.as_deref(), Some("imap.fastmail.com"));

        // Password stored -> TokenHealth::Valid, healthy.
        secrets
            .set_secret(&imap_password_secret_key("acc-imap-1"), "synthetic-app-pw")
            .unwrap();
        let valid = build_connections_health(&state, now()).unwrap();
        assert_eq!(valid.accounts[0].token, TokenHealth::Valid);
        assert!(!valid.accounts[0].reconnect_required);
        assert!(!valid.accounts[0].needs_attention);

        // Auth failure recorded -> TokenHealth::ReconnectRequired + needs_attention.
        state
            .db
            .mark_imap_auth_failure("acc-imap-1", "App password revoked", now())
            .unwrap();
        let revoked = build_connections_health(&state, now()).unwrap();
        assert_eq!(revoked.accounts[0].token, TokenHealth::ReconnectRequired);
        assert!(revoked.accounts[0].reconnect_required);
        assert!(revoked.accounts[0].needs_attention);
        assert_eq!(
            revoked.accounts[0].reconnect_reason.as_deref(),
            Some("App password revoked")
        );

        assert!(state.db.list_network_log(10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_legacy_byo_tokens_as_reconnect_required_and_omits_client_kind() {
        let secrets = InMemorySecretStore::new();
        save_tokens(&secrets, "acc-hearth", &tokens(30, true)).unwrap();
        let mut legacy_tokens = tokens(30, true);
        legacy_tokens.client_kind = hearth_mail_gmail::LegacyOAuthClientKind::BringYourOwn;
        save_tokens(&secrets, "acc-byo", &legacy_tokens).unwrap();

        let hearth = account_health(
            &secrets,
            &gmail_account("acc-hearth", "hearth@synthetic.example", Some(1)),
            false,
            now(),
        );
        assert_eq!(hearth.token, TokenHealth::Valid);
        assert!(!hearth.reconnect_required);
        let hearth_json = serde_json::to_string(&hearth).unwrap();
        assert!(!hearth_json.contains("oauth_client_kind"));

        let byo = account_health(
            &secrets,
            &gmail_account("acc-byo", "byo@synthetic.example", Some(1)),
            false,
            now(),
        );
        assert_eq!(byo.token, TokenHealth::ReconnectRequired);
        assert!(byo.reconnect_required);
        assert_eq!(
            byo.reconnect_reason.as_deref(),
            Some(LEGACY_BYO_RECONNECT_MESSAGE)
        );
        let byo_json = serde_json::to_string(&byo).unwrap();
        assert!(!byo_json.contains("oauth_client_kind"));
    }

    #[test]
    fn reports_gmail_dead_token_reconnect_required_from_account_state() {
        let dir =
            std::env::temp_dir().join(format!("hearth-gmail-health-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let acc = gmail_account("acc-gmail-dead", "dead@synthetic.example", Some(2));
        crate::storage::upsert_account(&state.db, &acc).unwrap();
        save_tokens(secrets.as_ref(), &acc.id, &tokens(30, true)).unwrap();

        let healthy = build_connections_health(&state, now()).unwrap();
        assert_eq!(healthy.accounts[0].token, TokenHealth::Valid);
        assert!(!healthy.accounts[0].reconnect_required);

        state
            .db
            .mark_account_reconnect_required(&acc.id, "invalid_grant: token revoked", now())
            .unwrap();
        let dead = build_connections_health(&state, now()).unwrap();
        assert_eq!(dead.accounts[0].token, TokenHealth::ReconnectRequired);
        assert!(dead.accounts[0].reconnect_required);
        assert!(dead.accounts[0].needs_attention);
        assert_eq!(
            dead.accounts[0].reconnect_reason.as_deref(),
            Some("invalid_grant: token revoked")
        );

        state
            .db
            .clear_account_reconnect_required(&acc.id, now())
            .unwrap();
        let cleared = build_connections_health(&state, now()).unwrap();
        assert_eq!(cleared.accounts[0].token, TokenHealth::Valid);
        assert!(!cleared.accounts[0].reconnect_required);
        assert_eq!(cleared.accounts[0].reconnect_reason, None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
