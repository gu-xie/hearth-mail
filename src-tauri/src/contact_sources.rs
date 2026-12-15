//! Optional contact sources for recipient autocomplete (GitHub issue #102, part B):
//! - macOS Contacts (`Contacts.framework`, read-only names & emails, off by default)
//! - Google People API (`contacts.readonly` + `contacts.other.readonly`, BYO Google OAuth
//!   accounts only, incremental consent isolated from Gmail mail tokens, off by default)
//!
//! Privacy invariants:
//! - Both sources default to OFF after install or upgrade.
//! - macOS Contacts NEVER prompts for permission on startup/upgrade or during status reads;
//!   permission is requested ONLY when the user explicitly toggles macOS Contacts ON.
//! - Google People uses an isolated Keychain key (`hearth.gmail.<account_id>.people_tokens`) so
//!   existing Gmail accounts are never forced to sign in again, and toggling OFF never affects
//!   Gmail mail tokens.
//! - Turning either source OFF deletes all rows that source imported from `contact_addresses`
//!   (cleanly preserving/recomputing any underlying mail-history rows).
//! - App logs and errors NEVER include email addresses, contact display names, or query text.

use std::collections::BTreeMap;
use std::time::Duration;

use chrono::Utc;
use hearth_core::contact_index::{ContactSource, OptionalContactCard};
use hearth_core::{Account, Database, MailProviderKind};
use hearth_mail_gmail::oauth::load_tokens;
use hearth_mail_gmail::GmailOAuthClientKind;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::commands::{emit_new_network_logs, HearthEventSink, TauriEventSink};
use crate::state::AppState;

/// `app_metadata` key storing whether macOS Contacts is enabled (`"1"` vs absent/`"0"`).
pub const METADATA_MACOS_CONTACTS_ENABLED: &str = "contact_source_macos_enabled";
/// `app_metadata` key storing RFC 3339 timestamp of the last macOS Contacts sync.
pub const METADATA_MACOS_CONTACTS_LAST_SYNCED_AT: &str = "contact_source_macos_last_synced_at";
/// `app_metadata` key storing the last sanitized error detail for macOS Contacts.
pub const METADATA_MACOS_CONTACTS_LAST_ERROR: &str = "contact_source_macos_last_error";
/// `app_metadata` key storing per-account Google People toggle/sync metadata (`BTreeMap<String, GooglePeopleAccountMeta>`).
pub const METADATA_GOOGLE_PEOPLE_ACCOUNTS_JSON: &str = "contact_source_google_people_accounts_json";

/// Default timeout waiting for the browser OAuth loopback callback during incremental Google People consent.
pub const GOOGLE_PEOPLE_OAUTH_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MacOsContactsPermission {
    NotDetermined,
    Authorized,
    Denied,
    Restricted,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacOsContactsSourceStatus {
    pub supported: bool,
    pub enabled: bool,
    pub permission: MacOsContactsPermission,
    pub synced_count: usize,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GooglePeopleAccountStatus {
    pub account_id: String,
    pub email: String,
    pub eligible: bool,
    pub ineligible_reason: Option<String>,
    pub enabled: bool,
    pub authorized: bool,
    pub synced_count: usize,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactSourcesStatus {
    pub macos_contacts: MacOsContactsSourceStatus,
    pub google_people: Vec<GooglePeopleAccountStatus>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct GooglePeopleAccountMeta {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    last_synced_at: Option<String>,
    #[serde(default)]
    last_error: Option<String>,
}

// ---------------------------------------------------------------------------
// macOS Contacts.framework FFI + testable trait abstraction
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod macos_ffi {
    use std::ffi::c_char;

    extern "C" {
        pub fn hearth_macos_contacts_authorization_status() -> i32;
        pub fn hearth_macos_contacts_request_access() -> i32;
        pub fn hearth_macos_contacts_fetch_json(out_error: *mut *mut c_char) -> *mut c_char;
        pub fn hearth_macos_contacts_free_string(ptr: *mut c_char);
    }
}

#[cfg(target_os = "macos")]
fn permission_from_ffi_code(code: i32) -> MacOsContactsPermission {
    match code {
        0 => MacOsContactsPermission::NotDetermined,
        1 => MacOsContactsPermission::Restricted,
        2 => MacOsContactsPermission::Denied,
        3 => MacOsContactsPermission::Authorized,
        _ => MacOsContactsPermission::Denied,
    }
}

/// Platform reader abstraction for macOS Contacts (`Contacts.framework`), enabling deterministic
/// unit tests without ever touching the host machine's real AddressBook.
pub trait MacOsContactsReader: Send + Sync {
    fn is_supported(&self) -> bool;
    /// Read-only permission query. Must NEVER trigger a macOS TCC prompt.
    fn authorization_status(&self) -> MacOsContactsPermission;
    /// Requests OS Contacts permission. Called ONLY when the user turns the toggle ON.
    fn request_access(&self) -> MacOsContactsPermission;
    /// Reads display names and email addresses ONLY. Never prompts.
    fn fetch_cards(&self) -> Result<Vec<OptionalContactCard>, String>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NativeMacOsContactsReader;

impl MacOsContactsReader for NativeMacOsContactsReader {
    fn is_supported(&self) -> bool {
        cfg!(target_os = "macos")
    }

    fn authorization_status(&self) -> MacOsContactsPermission {
        #[cfg(target_os = "macos")]
        {
            let code = unsafe { macos_ffi::hearth_macos_contacts_authorization_status() };
            permission_from_ffi_code(code)
        }
        #[cfg(not(target_os = "macos"))]
        {
            MacOsContactsPermission::Unsupported
        }
    }

    fn request_access(&self) -> MacOsContactsPermission {
        #[cfg(target_os = "macos")]
        {
            let code = unsafe { macos_ffi::hearth_macos_contacts_request_access() };
            permission_from_ffi_code(code)
        }
        #[cfg(not(target_os = "macos"))]
        {
            MacOsContactsPermission::Unsupported
        }
    }

    fn fetch_cards(&self) -> Result<Vec<OptionalContactCard>, String> {
        #[cfg(target_os = "macos")]
        {
            use std::ffi::{c_char, CStr};
            let mut err_ptr: *mut c_char = std::ptr::null_mut();
            let json_ptr = unsafe { macos_ffi::hearth_macos_contacts_fetch_json(&mut err_ptr) };

            if json_ptr.is_null() {
                let err_msg = if !err_ptr.is_null() {
                    let s = unsafe { CStr::from_ptr(err_ptr) }
                        .to_string_lossy()
                        .into_owned();
                    unsafe { macos_ffi::hearth_macos_contacts_free_string(err_ptr) };
                    s
                } else {
                    "Failed to read macOS Contacts".to_string()
                };
                return Err(err_msg);
            }

            if !err_ptr.is_null() {
                unsafe { macos_ffi::hearth_macos_contacts_free_string(err_ptr) };
            }

            let json_str = unsafe { CStr::from_ptr(json_ptr) }
                .to_string_lossy()
                .into_owned();
            unsafe { macos_ffi::hearth_macos_contacts_free_string(json_ptr) };

            serde_json::from_str::<Vec<OptionalContactCard>>(&json_str)
                .map_err(|_| "Failed to decode macOS Contacts payload".to_string())
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err("macOS Contacts is only available on macOS".to_string())
        }
    }
}

// ---------------------------------------------------------------------------
// Local SQLite app_metadata persistence (both sources OFF by default)
// ---------------------------------------------------------------------------

pub fn is_macos_contacts_enabled(db: &Database) -> bool {
    db.get_metadata(METADATA_MACOS_CONTACTS_ENABLED)
        .ok()
        .flatten()
        .as_deref()
        == Some("1")
}

fn set_macos_contacts_meta(
    db: &Database,
    enabled: bool,
    last_synced_at: Option<&str>,
    last_error: Option<&str>,
) -> Result<(), String> {
    db.set_metadata(
        METADATA_MACOS_CONTACTS_ENABLED,
        if enabled { "1" } else { "0" },
    )
    .map_err(|_| "failed to save macOS Contacts preference".to_string())?;
    db.set_metadata(
        METADATA_MACOS_CONTACTS_LAST_SYNCED_AT,
        last_synced_at.unwrap_or(""),
    )
    .map_err(|_| "failed to save macOS Contacts sync time".to_string())?;
    db.set_metadata(METADATA_MACOS_CONTACTS_LAST_ERROR, last_error.unwrap_or(""))
        .map_err(|_| "failed to save macOS Contacts status".to_string())?;
    Ok(())
}

fn read_non_empty_meta(db: &Database, key: &str) -> Option<String> {
    db.get_metadata(key)
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn load_google_people_meta(db: &Database) -> BTreeMap<String, GooglePeopleAccountMeta> {
    db.get_metadata(METADATA_GOOGLE_PEOPLE_ACCOUNTS_JSON)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_google_people_meta(
    db: &Database,
    map: &BTreeMap<String, GooglePeopleAccountMeta>,
) -> Result<(), String> {
    let serialized = serde_json::to_string(map)
        .map_err(|_| "failed to serialize Google People preferences".to_string())?;
    db.set_metadata(METADATA_GOOGLE_PEOPLE_ACCOUNTS_JSON, &serialized)
        .map_err(|_| "failed to save Google People preferences".to_string())
}

/// Cleans up per-account optional source preferences and isolated Google People tokens when an
/// account is disconnected (`remove_account`). Never affects other accounts.
pub fn cleanup_account_contact_sources(state: &AppState, account_id: &str) {
    let _ = state.gmail_provider.delete_people_tokens(account_id);
    let mut map = load_google_people_meta(&state.db);
    if map.remove(account_id).is_some() {
        let _ = save_google_people_meta(&state.db, &map);
    }
}

// ---------------------------------------------------------------------------
// Status snapshot (offline, zero network calls, zero OS permission prompts)
// ---------------------------------------------------------------------------

fn google_people_eligibility(state: &AppState, account: &Account) -> (bool, Option<String>) {
    if state.demo_mode {
        return (
            false,
            Some("Google People is unavailable in demo mode.".to_string()),
        );
    }
    if account.provider != MailProviderKind::Gmail {
        return (
            false,
            Some("Google People is only available for bring-your-own Google accounts.".to_string()),
        );
    }

    let Ok(tokens) = load_tokens(state.secrets.as_ref(), &account.id) else {
        return (
            false,
            Some("Reconnect this Gmail account before enabling Google People.".to_string()),
        );
    };

    if tokens.client_kind != GmailOAuthClientKind::BringYourOwn {
        return (
            false,
            Some(
                "Available only for accounts signed in with your own Google OAuth client."
                    .to_string(),
            ),
        );
    }

    if state.gmail_provider.effective_oauth_client().0.is_none() {
        return (
            false,
            Some(
                "Configure your own Google OAuth client in Accounts & Connections first."
                    .to_string(),
            ),
        );
    }

    (true, None)
}

/// Builds the full optional contact-source status snapshot.
///
/// Privacy & safety invariants:
/// - Zero network calls.
/// - Zero macOS permission prompts (uses read-only TCC status only, skipped in demo mode).
pub fn get_contact_sources_status_with_reader(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
) -> Result<ContactSourcesStatus, String> {
    let supported = reader.is_supported();
    let macos_enabled = is_macos_contacts_enabled(&state.db);
    let permission = if !supported {
        MacOsContactsPermission::Unsupported
    } else if state.demo_mode {
        MacOsContactsPermission::NotDetermined
    } else {
        reader.authorization_status()
    };
    let macos_synced_count = state
        .db
        .count_optional_source_contacts(ContactSource::Contacts, None)
        .map_err(|_| "failed to count imported macOS Contacts".to_string())?;
    let macos_last_synced_at =
        read_non_empty_meta(&state.db, METADATA_MACOS_CONTACTS_LAST_SYNCED_AT);
    let macos_last_error = read_non_empty_meta(&state.db, METADATA_MACOS_CONTACTS_LAST_ERROR);

    let accounts = state
        .db
        .list_accounts()
        .map_err(|_| "failed to list accounts".to_string())?;
    let people_meta = load_google_people_meta(&state.db);

    let mut google_people = Vec::new();
    for account in accounts
        .into_iter()
        .filter(|a| a.provider == MailProviderKind::Gmail)
    {
        let (eligible, ineligible_reason) = google_people_eligibility(state, &account);
        let meta = people_meta.get(&account.id);
        let enabled = meta.is_some_and(|m| m.enabled) && eligible;
        let authorized =
            !state.demo_mode && state.gmail_provider.has_people_authorization(&account.id);
        let synced_count = state
            .db
            .count_optional_source_contacts(ContactSource::People, Some(&account.id))
            .map_err(|_| "failed to count imported Google People contacts".to_string())?;

        google_people.push(GooglePeopleAccountStatus {
            account_id: account.id,
            email: account.email,
            eligible,
            ineligible_reason,
            enabled,
            authorized,
            synced_count,
            last_synced_at: meta.and_then(|m| m.last_synced_at.clone()),
            last_error: meta.and_then(|m| m.last_error.clone()),
        });
    }

    Ok(ContactSourcesStatus {
        macos_contacts: MacOsContactsSourceStatus {
            supported,
            enabled: macos_enabled && supported,
            permission,
            synced_count: macos_synced_count,
            last_synced_at: macos_last_synced_at,
            last_error: macos_last_error,
        },
        google_people,
    })
}

// ---------------------------------------------------------------------------
// macOS Contacts toggle & refresh
// ---------------------------------------------------------------------------

fn sync_macos_contacts_cards(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
) -> Result<(), String> {
    let cards = reader.fetch_cards()?;
    let accounts = state
        .db
        .list_accounts()
        .map_err(|_| "failed to list accounts".to_string())?;
    let account_ids: Vec<String> = accounts.into_iter().map(|a| a.id).collect();
    let now = Utc::now();
    let synced = state
        .db
        .replace_optional_contacts(
            ContactSource::Contacts,
            &account_ids,
            &cards,
            now.timestamp(),
        )
        .map_err(|_| "failed to store imported macOS Contacts".to_string())?;
    let note = if account_ids.is_empty() {
        Some("Connect a mail account to index macOS Contacts.")
    } else {
        None
    };
    set_macos_contacts_meta(&state.db, true, Some(&now.to_rfc3339()), note)?;
    tracing::debug!(
        synced_addresses = synced,
        account_count = account_ids.len(),
        "macos contacts sync complete"
    );
    Ok(())
}

/// Turns macOS Contacts ON (requesting permission ONLY now and importing names/emails only)
/// or OFF (deleting all `source = 'contacts'` rows from `contact_addresses`).
pub fn set_macos_contacts_enabled_with_reader(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
    enabled: bool,
) -> Result<ContactSourcesStatus, String> {
    if !enabled {
        let deleted = state
            .db
            .delete_optional_contact_source(ContactSource::Contacts, None)
            .map_err(|_| "failed to delete imported macOS Contacts".to_string())?;
        set_macos_contacts_meta(&state.db, false, None, None)?;
        tracing::debug!(
            removed_addresses = deleted,
            "macos contacts disabled and imported rows deleted"
        );
        return get_contact_sources_status_with_reader(state, reader);
    }

    if !reader.is_supported() {
        set_macos_contacts_meta(
            &state.db,
            false,
            None,
            Some("macOS Contacts is only available on macOS."),
        )?;
        return get_contact_sources_status_with_reader(state, reader);
    }

    if state.demo_mode {
        set_macos_contacts_meta(
            &state.db,
            false,
            None,
            Some("macOS Contacts is unavailable in demo mode."),
        )?;
        return get_contact_sources_status_with_reader(state, reader);
    }

    let permission = reader.request_access();
    if permission != MacOsContactsPermission::Authorized {
        let reason = match permission {
            MacOsContactsPermission::Denied => "macOS Contacts access was denied.",
            MacOsContactsPermission::Restricted => {
                "macOS Contacts access is restricted on this Mac."
            }
            MacOsContactsPermission::Unsupported => "macOS Contacts is only available on macOS.",
            MacOsContactsPermission::NotDetermined => "macOS Contacts permission was not granted.",
            MacOsContactsPermission::Authorized => unreachable!(),
        };
        set_macos_contacts_meta(&state.db, false, None, Some(reason))?;
        return get_contact_sources_status_with_reader(state, reader);
    }

    if let Err(err) = sync_macos_contacts_cards(state, reader) {
        set_macos_contacts_meta(&state.db, false, None, Some(&err))?;
    }

    get_contact_sources_status_with_reader(state, reader)
}

/// Refreshes macOS Contacts when already enabled (never prompts if denied).
pub fn refresh_macos_contacts_with_reader(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
) -> Result<ContactSourcesStatus, String> {
    if !is_macos_contacts_enabled(&state.db) {
        return Err("macOS Contacts is not enabled.".to_string());
    }
    if !reader.is_supported() {
        return Err("macOS Contacts is only available on macOS.".to_string());
    }
    if state.demo_mode {
        return Err("macOS Contacts is unavailable in demo mode.".to_string());
    }

    let permission = reader.authorization_status();
    if permission != MacOsContactsPermission::Authorized {
        let reason = match permission {
            MacOsContactsPermission::Denied => "macOS Contacts access was denied.",
            MacOsContactsPermission::Restricted => {
                "macOS Contacts access is restricted on this Mac."
            }
            _ => "macOS Contacts permission is required.",
        };
        let last_synced = read_non_empty_meta(&state.db, METADATA_MACOS_CONTACTS_LAST_SYNCED_AT);
        set_macos_contacts_meta(&state.db, true, last_synced.as_deref(), Some(reason))?;
        return get_contact_sources_status_with_reader(state, reader);
    }

    if let Err(err) = sync_macos_contacts_cards(state, reader) {
        let last_synced = read_non_empty_meta(&state.db, METADATA_MACOS_CONTACTS_LAST_SYNCED_AT);
        set_macos_contacts_meta(&state.db, true, last_synced.as_deref(), Some(&err))?;
    }

    get_contact_sources_status_with_reader(state, reader)
}

// ---------------------------------------------------------------------------
// Google People toggle & refresh (BYO Google accounts only, incremental consent)
// ---------------------------------------------------------------------------

async fn sync_google_people_account_cards(
    state: &AppState,
    account: &Account,
) -> Result<usize, String> {
    let cards = state
        .gmail_provider
        .fetch_google_people_contacts(account)
        .await
        .map_err(|e| e.to_string())?;
    let now = Utc::now();
    let synced = state
        .db
        .replace_optional_contacts(
            ContactSource::People,
            std::slice::from_ref(&account.id),
            &cards,
            now.timestamp(),
        )
        .map_err(|_| "failed to store imported Google People contacts".to_string())?;

    let mut meta = load_google_people_meta(&state.db);
    meta.insert(
        account.id.clone(),
        GooglePeopleAccountMeta {
            enabled: true,
            last_synced_at: Some(now.to_rfc3339()),
            last_error: None,
        },
    );
    save_google_people_meta(&state.db, &meta)?;
    tracing::debug!(
        synced_addresses = synced,
        "google people contact sync complete"
    );
    Ok(synced)
}

/// Turns Google People ON (BYO Google accounts only; incremental consent without touching Gmail
/// mail tokens) or OFF (deleting all `source = 'people'` rows and isolated People tokens for
/// `account_id`).
pub async fn set_google_people_contacts_enabled_with_deps<F>(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
    sink: Option<&dyn HearthEventSink>,
    account_id: String,
    enabled: bool,
    open_url: F,
    oauth_timeout: Duration,
) -> Result<ContactSourcesStatus, String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let trimmed_id = account_id.trim().to_string();
    if trimmed_id.is_empty() {
        return Err("Account ID is required.".to_string());
    }

    if !enabled {
        let deleted = state
            .db
            .delete_optional_contact_source(ContactSource::People, Some(&trimmed_id))
            .map_err(|_| "failed to delete imported Google People contacts".to_string())?;
        let _ = state.gmail_provider.delete_people_tokens(&trimmed_id);
        let mut meta = load_google_people_meta(&state.db);
        meta.insert(
            trimmed_id,
            GooglePeopleAccountMeta {
                enabled: false,
                last_synced_at: None,
                last_error: None,
            },
        );
        save_google_people_meta(&state.db, &meta)?;
        tracing::debug!(
            removed_addresses = deleted,
            "google people disabled and imported rows deleted"
        );
        return get_contact_sources_status_with_reader(state, reader);
    }

    let account = state
        .db
        .get_account(&trimmed_id)
        .map_err(|_| "failed to load account".to_string())?
        .ok_or_else(|| "Account not found.".to_string())?;
    let (eligible, reason) = google_people_eligibility(state, &account);
    if !eligible {
        return Err(reason.unwrap_or_else(|| {
            "Google People is only available for bring-your-own Google sign-in accounts."
                .to_string()
        }));
    }

    let started_at = Utc::now();

    if !state.gmail_provider.has_people_authorization(&account.id) {
        let session = state
            .gmail_provider
            .start_people_incremental_oauth(Some(&account.email))
            .await
            .map_err(|e| e.to_string())?;

        if let Err(err) = open_url(&session.authorize_url) {
            let mut meta = load_google_people_meta(&state.db);
            meta.insert(
                account.id.clone(),
                GooglePeopleAccountMeta {
                    enabled: false,
                    last_synced_at: None,
                    last_error: Some(err),
                },
            );
            let _ = save_google_people_meta(&state.db, &meta);
            return get_contact_sources_status_with_reader(state, reader);
        }

        let verifier = session.code_verifier.clone();
        let cb_res = session.wait_for_callback(oauth_timeout).await;
        let exchange_res = match cb_res {
            Ok(cb) => {
                state
                    .gmail_provider
                    .exchange_people_code(&account.id, &cb.code, &verifier, &cb.redirect_uri)
                    .await
            }
            Err(err) => Err(err),
        };
        if let Some(s) = sink {
            emit_new_network_logs(state, s, started_at);
        }
        if let Err(err) = exchange_res {
            let mut meta = load_google_people_meta(&state.db);
            meta.insert(
                account.id.clone(),
                GooglePeopleAccountMeta {
                    enabled: false,
                    last_synced_at: None,
                    last_error: Some(err.to_string()),
                },
            );
            let _ = save_google_people_meta(&state.db, &meta);
            return get_contact_sources_status_with_reader(state, reader);
        }
    }

    let sync_res = sync_google_people_account_cards(state, &account).await;
    if let Some(s) = sink {
        emit_new_network_logs(state, s, started_at);
    }
    if let Err(err) = sync_res {
        let mut meta = load_google_people_meta(&state.db);
        meta.insert(
            account.id.clone(),
            GooglePeopleAccountMeta {
                enabled: false,
                last_synced_at: None,
                last_error: Some(err),
            },
        );
        let _ = save_google_people_meta(&state.db, &meta);
    }

    get_contact_sources_status_with_reader(state, reader)
}

/// Refreshes Google People saved and other contacts for an already-enabled BYO Google account.
pub async fn refresh_google_people_contacts_with_deps(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
    sink: Option<&dyn HearthEventSink>,
    account_id: String,
) -> Result<ContactSourcesStatus, String> {
    let trimmed_id = account_id.trim().to_string();
    let account = state
        .db
        .get_account(&trimmed_id)
        .map_err(|_| "failed to load account".to_string())?
        .ok_or_else(|| "Account not found.".to_string())?;
    let (eligible, reason) = google_people_eligibility(state, &account);
    if !eligible {
        return Err(reason.unwrap_or_else(|| {
            "Google People is only available for bring-your-own Google sign-in accounts."
                .to_string()
        }));
    }

    let meta = load_google_people_meta(&state.db);
    if !meta.get(&account.id).is_some_and(|m| m.enabled) {
        return Err("Google People is not enabled for this account.".to_string());
    }

    let started_at = Utc::now();
    let sync_res = sync_google_people_account_cards(state, &account).await;
    if let Some(s) = sink {
        emit_new_network_logs(state, s, started_at);
    }
    if let Err(err) = sync_res {
        let mut updated_meta = load_google_people_meta(&state.db);
        let prev_synced = updated_meta
            .get(&account.id)
            .and_then(|m| m.last_synced_at.clone());
        updated_meta.insert(
            account.id.clone(),
            GooglePeopleAccountMeta {
                enabled: true,
                last_synced_at: prev_synced,
                last_error: Some(err),
            },
        );
        let _ = save_google_people_meta(&state.db, &updated_meta);
    }

    get_contact_sources_status_with_reader(state, reader)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_contact_sources_status(
    state: State<'_, AppState>,
) -> Result<ContactSourcesStatus, String> {
    let app_state = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        get_contact_sources_status_with_reader(&app_state, &NativeMacOsContactsReader)
    })
    .await
    .map_err(|_| "contact sources status task failed".to_string())?
}

#[tauri::command]
pub async fn set_macos_contacts_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<ContactSourcesStatus, String> {
    let app_state = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        set_macos_contacts_enabled_with_reader(&app_state, &NativeMacOsContactsReader, enabled)
    })
    .await
    .map_err(|_| "macOS Contacts toggle task failed".to_string())?
}

#[tauri::command]
pub async fn refresh_macos_contacts(
    state: State<'_, AppState>,
) -> Result<ContactSourcesStatus, String> {
    let app_state = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        refresh_macos_contacts_with_reader(&app_state, &NativeMacOsContactsReader)
    })
    .await
    .map_err(|_| "macOS Contacts refresh task failed".to_string())?
}

#[tauri::command]
pub async fn set_google_people_contacts_enabled(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    enabled: bool,
) -> Result<ContactSourcesStatus, String> {
    let sink = TauriEventSink::new(app);
    set_google_people_contacts_enabled_with_deps(
        &state,
        &NativeMacOsContactsReader,
        Some(&sink),
        account_id,
        enabled,
        crate::onboarding::open_in_browser,
        GOOGLE_PEOPLE_OAUTH_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub async fn refresh_google_people_contacts(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<ContactSourcesStatus, String> {
    let sink = TauriEventSink::new(app);
    refresh_google_people_contacts_with_deps(
        &state,
        &NativeMacOsContactsReader,
        Some(&sink),
        account_id,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration as ChronoDuration;
    use hearth_core::contact_index::ContactSearchRequest;
    use hearth_core::{InMemorySecretStore, NetworkLogPurpose, SecretStore};
    use hearth_mail_gmail::oauth::{
        people_token_secret_key, save_tokens, token_secret_key, OAuthTokens,
        GOOGLE_PEOPLE_CONTACTS_SCOPE, GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
    };
    use hearth_mail_gmail::{GmailConfig, GmailProvider};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use url::Url;

    struct FakeMacOsContactsReader {
        supported: bool,
        permission: Mutex<MacOsContactsPermission>,
        next_permission_after_request: Mutex<MacOsContactsPermission>,
        request_calls: AtomicUsize,
        fetch_calls: AtomicUsize,
        cards: Mutex<Vec<OptionalContactCard>>,
    }

    impl FakeMacOsContactsReader {
        fn new(
            initial: MacOsContactsPermission,
            after_request: MacOsContactsPermission,
            cards: Vec<OptionalContactCard>,
        ) -> Self {
            Self {
                supported: true,
                permission: Mutex::new(initial),
                next_permission_after_request: Mutex::new(after_request),
                request_calls: AtomicUsize::new(0),
                fetch_calls: AtomicUsize::new(0),
                cards: Mutex::new(cards),
            }
        }
    }

    impl MacOsContactsReader for FakeMacOsContactsReader {
        fn is_supported(&self) -> bool {
            self.supported
        }

        fn authorization_status(&self) -> MacOsContactsPermission {
            *self.permission.lock().unwrap()
        }

        fn request_access(&self) -> MacOsContactsPermission {
            self.request_calls.fetch_add(1, Ordering::SeqCst);
            let next = *self.next_permission_after_request.lock().unwrap();
            *self.permission.lock().unwrap() = next;
            next
        }

        fn fetch_cards(&self) -> Result<Vec<OptionalContactCard>, String> {
            self.fetch_calls.fetch_add(1, Ordering::SeqCst);
            if *self.permission.lock().unwrap() != MacOsContactsPermission::Authorized {
                return Err("macOS Contacts access is not authorized".to_string());
            }
            Ok(self.cards.lock().unwrap().clone())
        }
    }

    fn seed_gmail_account(state: &AppState, id: &str, email: &str, kind: GmailOAuthClientKind) {
        let now = Utc::now();
        let acct = Account {
            id: id.to_string(),
            provider: MailProviderKind::Gmail,
            email: email.to_string(),
            display_name: Some(email.to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        crate::storage::upsert_account(&state.db, &acct).unwrap();
        let tokens = OAuthTokens {
            access_token: "synthetic-gmail-access".to_string(),
            refresh_token: Some("synthetic-gmail-refresh".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: Some(now + ChronoDuration::minutes(30)),
            client_kind: kind,
        };
        save_tokens(state.secrets.as_ref(), id, &tokens).unwrap();
    }

    #[test]
    fn info_plist_declares_ns_contacts_usage_description() {
        let plist_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Info.plist");
        let val = plist::Value::from_file(&plist_path).expect("parse src-tauri/Info.plist");
        let dict = val.as_dictionary().expect("Info.plist root dictionary");
        let desc = dict
            .get("NSContactsUsageDescription")
            .and_then(|v| v.as_string())
            .expect("NSContactsUsageDescription string present");
        assert!(
            !desc.trim().is_empty(),
            "NSContactsUsageDescription must be non-empty"
        );
    }

    #[test]
    fn optional_sources_default_off_and_status_never_prompts_or_hits_network() {
        let dir =
            std::env::temp_dir().join(format!("hearth-sources-default-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                client_id: "000000000000-synthetic.apps.googleusercontent.com".to_string(),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_gmail_account(
            &state,
            "acc-byo",
            "alex.byo@example.com",
            GmailOAuthClientKind::BringYourOwn,
        );
        seed_gmail_account(
            &state,
            "acc-hearth",
            "alex.hearth@example.com",
            GmailOAuthClientKind::Hearth,
        );

        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::Authorized,
            vec![],
        );

        let status = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        assert!(!status.macos_contacts.enabled);
        assert_eq!(
            status.macos_contacts.permission,
            MacOsContactsPermission::NotDetermined
        );
        assert_eq!(status.macos_contacts.synced_count, 0);
        // CRITICAL: status read must NEVER prompt for Contacts permission or fetch cards.
        assert_eq!(reader.request_calls.load(Ordering::SeqCst), 0);
        assert_eq!(reader.fetch_calls.load(Ordering::SeqCst), 0);

        // Google People: off by default, eligible ONLY for BYO Google account.
        assert_eq!(status.google_people.len(), 2);
        let byo = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo")
            .unwrap();
        assert!(byo.eligible);
        assert!(!byo.enabled);
        assert!(!byo.authorized);
        assert_eq!(byo.synced_count, 0);

        let hearth = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-hearth")
            .unwrap();
        assert!(!hearth.eligible);
        assert!(!hearth.enabled);
        assert!(hearth.ineligible_reason.is_some());

        assert!(state.db.list_network_log(20).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn macos_contacts_toggle_prompts_only_on_enable_imports_multi_address_and_deletes_on_disable() {
        let dir =
            std::env::temp_dir().join(format!("hearth-macos-contacts-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        seed_gmail_account(
            &state,
            "acc-work",
            "alex.work@example.com",
            GmailOAuthClientKind::BringYourOwn,
        );

        // Denied permission keeps toggle OFF and stores zero rows.
        let denied_reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::Denied,
            vec![OptionalContactCard {
                display_name: Some("Taylor Brooks".to_string()),
                emails: vec!["taylor@example.com".to_string()],
            }],
        );
        let denied_status =
            set_macos_contacts_enabled_with_reader(&state, &denied_reader, true).unwrap();
        assert_eq!(denied_reader.request_calls.load(Ordering::SeqCst), 1);
        assert_eq!(denied_reader.fetch_calls.load(Ordering::SeqCst), 0);
        assert!(!denied_status.macos_contacts.enabled);
        assert_eq!(
            denied_status.macos_contacts.permission,
            MacOsContactsPermission::Denied
        );
        assert!(denied_status.macos_contacts.last_error.is_some());
        assert_eq!(denied_status.macos_contacts.synced_count, 0);

        // Authorized permission imports multi-address card as separate rows sharing display name.
        let ok_reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::Authorized,
            vec![OptionalContactCard {
                display_name: Some("Morgan Lee".to_string()),
                emails: vec![
                    "morgan.work@example.com".to_string(),
                    "morgan.home@example.com".to_string(),
                ],
            }],
        );
        let enabled_status =
            set_macos_contacts_enabled_with_reader(&state, &ok_reader, true).unwrap();
        assert_eq!(ok_reader.request_calls.load(Ordering::SeqCst), 1);
        assert_eq!(ok_reader.fetch_calls.load(Ordering::SeqCst), 1);
        assert!(enabled_status.macos_contacts.enabled);
        assert_eq!(
            enabled_status.macos_contacts.permission,
            MacOsContactsPermission::Authorized
        );
        assert_eq!(enabled_status.macos_contacts.synced_count, 2);
        assert!(enabled_status.macos_contacts.last_synced_at.is_some());

        let hits = state
            .db
            .search_contacts(&ContactSearchRequest {
                query: "morgan".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits
            .iter()
            .all(|h| h.display_name.as_deref() == Some("Morgan Lee")
                && h.source == ContactSource::Contacts));

        // Toggling OFF deletes ALL source = 'contacts' rows.
        let disabled_status =
            set_macos_contacts_enabled_with_reader(&state, &ok_reader, false).unwrap();
        assert!(!disabled_status.macos_contacts.enabled);
        assert_eq!(disabled_status.macos_contacts.synced_count, 0);
        assert!(state
            .db
            .search_contacts(&ContactSearchRequest {
                query: "morgan".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            })
            .unwrap()
            .is_empty());
        assert!(state.db.list_network_log(20).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn google_people_incremental_consent_preserves_gmail_tokens_syncs_and_deletes_on_disable()
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let mock_server = std::thread::spawn(move || {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.starts_with("POST /token") {
                    serde_json::json!({
                        "access_token": "synthetic-people-access",
                        "refresh_token": "synthetic-people-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": format!("{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
                    })
                    .to_string()
                } else if first_line.contains("/v1/people/me/connections") {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Sam Saved", "metadata": { "primary": true } }],
                            "emailAddresses": [
                                { "value": "sam.saved@example.com" },
                                { "value": "sam.alt@example.com" }
                            ]
                        }]
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "otherContacts": [{
                            "names": [{ "displayName": "Riley Other" }],
                            "emailAddresses": [{ "value": "riley.other@example.com" }]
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

        let dir = std::env::temp_dir().join(format!("hearth-people-flow-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let base = format!("http://{addr}");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                people_api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                client_id: "000000000000-syntheticbyo.apps.googleusercontent.com".to_string(),
                client_secret: Some("synthetic-secret".to_string()),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_gmail_account(
            &state,
            "acc-byo",
            "alex.byo@example.com",
            GmailOAuthClientKind::BringYourOwn,
        );
        seed_gmail_account(
            &state,
            "acc-hearth",
            "alex.hearth@example.com",
            GmailOAuthClientKind::Hearth,
        );

        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        // Official Hearth OAuth account MUST be refused.
        let hearth_err = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-hearth".to_string(),
            true,
            |_| Ok(()),
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(hearth_err.contains("your own Google OAuth client"));

        // Capture original Gmail mail token to verify it is NEVER modified.
        let original_gmail_token = secrets
            .get_secret(&token_secret_key("acc-byo"))
            .unwrap()
            .unwrap();

        // Simulate browser redirect back to the loopback callback URL.
        let status = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-byo".to_string(),
            true,
            |authorize_url| {
                let parsed = Url::parse(authorize_url).unwrap();
                let mut redirect_uri = String::new();
                let mut state_param = String::new();
                let mut scope_param = String::new();
                let mut include_granted = String::new();
                for (k, v) in parsed.query_pairs() {
                    match k.as_ref() {
                        "redirect_uri" => redirect_uri = v.into_owned(),
                        "state" => state_param = v.into_owned(),
                        "scope" => scope_param = v.into_owned(),
                        "include_granted_scopes" => include_granted = v.into_owned(),
                        _ => {}
                    }
                }
                assert_eq!(include_granted, "true");
                assert!(scope_param.contains(GOOGLE_PEOPLE_CONTACTS_SCOPE));
                assert!(scope_param.contains(GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE));

                std::thread::spawn(move || {
                    let cb = Url::parse(&redirect_uri).unwrap();
                    let host = format!("{}:{}", cb.host_str().unwrap(), cb.port().unwrap());
                    let mut stream = std::net::TcpStream::connect(host).unwrap();
                    let req = format!(
                        "GET /oauth/callback?code=synthetic-auth-code&state={state_param} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(req.as_bytes());
                });
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();

        let _ = mock_server.join();

        let byo = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo")
            .unwrap();
        assert!(byo.enabled);
        assert!(byo.authorized);
        assert_eq!(byo.synced_count, 3);
        assert!(byo.last_synced_at.is_some());
        assert_eq!(byo.last_error, None);

        // Main Gmail mail token is 100% untouched!
        assert_eq!(
            secrets
                .get_secret(&token_secret_key("acc-byo"))
                .unwrap()
                .unwrap(),
            original_gmail_token
        );
        assert!(secrets
            .has_secret(&people_token_secret_key("acc-byo"))
            .unwrap());

        // Search returns imported People contacts with ZERO new network_log entries.
        let logs_before_search = state.db.list_network_log(50).unwrap();
        assert_eq!(logs_before_search.len(), 3); // token + connections + otherContacts
        for entry in &logs_before_search {
            let json = serde_json::to_string(entry).unwrap();
            assert!(!json.contains("sam.saved@example.com"));
            assert!(!json.contains("riley.other@example.com"));
            assert!(!entry.path.contains('?'));
            if entry.purpose == NetworkLogPurpose::ExternalApproved {
                assert!(
                    entry.path == "/v1/people/me/connections" || entry.path == "/v1/otherContacts"
                );
            }
        }

        let hits = state
            .db
            .search_contacts(&ContactSearchRequest {
                query: "sam".to_string(),
                from_account_id: "acc-byo".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|h| h.source == ContactSource::People));
        assert_eq!(
            state.db.list_network_log(50).unwrap().len(),
            logs_before_search.len(),
            "lookup must write zero network_log rows"
        );

        // Toggle OFF deletes all source = 'people' rows and People tokens, while keeping Gmail mail tokens intact!
        let disabled = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-byo".to_string(),
            false,
            |_| unreachable!(),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let byo_off = disabled
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo")
            .unwrap();
        assert!(!byo_off.enabled);
        assert!(!byo_off.authorized);
        assert_eq!(byo_off.synced_count, 0);
        assert!(!secrets
            .has_secret(&people_token_secret_key("acc-byo"))
            .unwrap());
        assert_eq!(
            secrets
                .get_secret(&token_secret_key("acc-byo"))
                .unwrap()
                .unwrap(),
            original_gmail_token
        );
        assert!(state
            .db
            .search_contacts(&ContactSearchRequest {
                query: "sam".to_string(),
                from_account_id: "acc-byo".to_string(),
                ..Default::default()
            })
            .unwrap()
            .is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    struct CaptureVisitor(String);

    impl tracing::field::Visit for CaptureVisitor {
        fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
            self.0.push_str(&format!(" {}={:?}", field.name(), value));
        }

        fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
            self.0.push_str(&format!(" {}={}", field.name(), value));
        }
    }

    struct CapturingSubscriber {
        lines: Arc<Mutex<Vec<String>>>,
    }

    impl tracing::Subscriber for CapturingSubscriber {
        fn enabled(&self, _metadata: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            let mut visitor = CaptureVisitor(String::new());
            event.record(&mut visitor);
            self.lines.lock().unwrap().push(visitor.0);
        }
        fn enter(&self, _span: &tracing::span::Id) {}
        fn exit(&self, _span: &tracing::span::Id) {}
    }

    #[test]
    fn optional_source_app_logs_and_lookup_never_leak_emails_or_hit_network() {
        let dir =
            std::env::temp_dir().join(format!("hearth-sources-privacy-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        seed_gmail_account(
            &state,
            "acc-priv",
            "owner.private@example.com",
            GmailOAuthClientKind::BringYourOwn,
        );

        let canary_email = "canary.contacts@example.com";
        let canary_name = "Canary ContactsPerson";
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::Authorized,
            vec![OptionalContactCard {
                display_name: Some(canary_name.to_string()),
                emails: vec![canary_email.to_string()],
            }],
        );

        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let dispatch = tracing::Dispatch::new(CapturingSubscriber {
            lines: Arc::clone(&captured),
        });

        tracing::dispatcher::with_default(&dispatch, || {
            let _ = get_contact_sources_status_with_reader(&state, &reader).unwrap();
            let _ = set_macos_contacts_enabled_with_reader(&state, &reader, true).unwrap();
            let _ = refresh_macos_contacts_with_reader(&state, &reader).unwrap();
            let hits = state
                .db
                .search_contacts(&ContactSearchRequest {
                    query: "canary".to_string(),
                    from_account_id: "acc-priv".to_string(),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].email, canary_email);
            let _ = set_macos_contacts_enabled_with_reader(&state, &reader, false).unwrap();
        });

        assert!(state.db.list_network_log(50).unwrap().is_empty());
        let all_logs = captured.lock().unwrap().join("\n").to_lowercase();
        for forbidden in [
            canary_email,
            "canary.contacts",
            "canary contactsperson",
            "owner.private@example.com",
            "@example.com",
        ] {
            assert!(
                !all_logs.contains(forbidden),
                "app logs leaked '{forbidden}': {all_logs}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
