//! Optional contact sources for recipient autocomplete (GitHub issues #102 & #135):
//! - macOS Contacts (`Contacts.framework`, read-only names & emails, off by default)
//! - Saved Google Contacts via People API (`contacts.readonly`,
//!   requested at Google sign-in with granular consent and standalone consent isolated from Gmail
//!   mail tokens)
//!
//! Privacy invariants:
//! - macOS Contacts defaults to OFF after install or upgrade and NEVER prompts for permission
//!   on startup/upgrade or during status reads; permission is requested ONLY when the user
//!   explicitly toggles macOS Contacts ON.
//! - Google contacts incremental consent uses an isolated Keychain key
//!   (`hearth.gmail.<account_id>.people_tokens`) so existing Gmail accounts are never forced to
//!   sign out, and toggling OFF never affects Gmail mail tokens or revokes Google grants.
//! - Turning either source OFF deletes all rows that source imported from `contact_addresses`
//!   (cleanly preserving/recomputing any underlying mail-history rows).
//! - App logs and errors NEVER include email addresses, contact display names, or query text.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use chrono::Utc;
use hearth_core::contact_index::{ContactSource, OptionalContactCard};
use hearth_core::{Account, Database, HearthError, MailProviderKind};
use hearth_mail_gmail::oauth::{load_tokens, GooglePeopleScopeStatus};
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
/// `app_metadata` key storing whether the one-time Google contacts reconnect banner was dismissed (`"1"`).
pub const METADATA_GOOGLE_CONTACTS_RECONNECT_DISMISSED: &str =
    "contact_source_google_contacts_reconnect_dismissed";
/// `app_metadata` key storing JSON set of account IDs whose legacy Google Other Contacts cache
/// migration (`contacts.other.readonly` removal) has completed.
pub const METADATA_OTHER_CONTACTS_CACHE_MIGRATED_ACCOUNTS_JSON: &str =
    "contact_source_other_contacts_migrated_accounts_v1";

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
    pub saved_contacts_granted: bool,
    pub synced_count: usize,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GoogleContactsReconnectAccount {
    pub account_id: String,
    pub email: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct GoogleContactsReconnectPrompt {
    pub should_show: bool,
    pub dismissed: bool,
    pub accounts: Vec<GoogleContactsReconnectAccount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactSourcesStatus {
    pub macos_contacts: MacOsContactsSourceStatus,
    pub google_people: Vec<GooglePeopleAccountStatus>,
    pub google_contacts_reconnect_prompt: GoogleContactsReconnectPrompt,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct GooglePeopleAccountMeta {
    #[serde(default)]
    enabled: bool,
    /// Set when the user explicitly turns Google contacts OFF so upgrades or subsequent
    /// sign-ins never re-enable it behind their back.
    #[serde(default)]
    user_disabled: bool,
    /// Set when the user completes Gmail sign-in without granting contacts scopes so we do not
    /// immediately show the existing-account upgrade banner for an account they just declined.
    #[serde(default)]
    declined_at_signin: bool,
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

fn is_explicitly_disabled(meta: Option<&GooglePeopleAccountMeta>) -> bool {
    meta.is_some_and(|m| {
        m.user_disabled || (!m.enabled && !m.declined_at_signin && m.last_error.is_none())
    })
}

pub(crate) fn is_google_people_explicitly_disabled(db: &Database, account_id: &str) -> bool {
    let map = load_google_people_meta(db);
    is_explicitly_disabled(map.get(account_id))
}

pub fn is_google_contacts_reconnect_dismissed(db: &Database) -> bool {
    db.get_metadata(METADATA_GOOGLE_CONTACTS_RECONNECT_DISMISSED)
        .ok()
        .flatten()
        .as_deref()
        == Some("1")
}

fn format_people_error(err: HearthError) -> String {
    match err {
        HearthError::Provider { message, .. }
        | HearthError::Config(message)
        | HearthError::AuthRequired { message, .. } => message,
        other => other.to_string(),
    }
}

/// Cleans up per-account optional source preferences, imported Google contacts rows, and isolated
/// Google People tokens when an account is disconnected (`remove_account`). Never affects other
/// accounts.
pub fn cleanup_account_contact_sources(state: &AppState, account_id: &str) {
    let _ = state.gmail_provider.delete_people_tokens(account_id);
    let _ = state
        .db
        .delete_optional_contact_source(ContactSource::People, Some(account_id));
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
            Some("Google contacts are unavailable in demo mode.".to_string()),
        );
    }
    if account.provider != MailProviderKind::Gmail {
        return (
            false,
            Some("Google contacts are only available for Gmail accounts.".to_string()),
        );
    }

    match load_tokens(state.secrets.as_ref(), &account.id) {
        Ok(tokens) if tokens.is_official() => {}
        _ => {
            return (
                false,
                Some("Reconnect this Gmail account before enabling Google contacts.".to_string()),
            );
        }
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
    let reconnect_dismissed = is_google_contacts_reconnect_dismissed(&state.db);

    let mut google_people = Vec::new();
    let mut reconnect_accounts = Vec::new();
    for account in accounts
        .into_iter()
        .filter(|a| a.provider == MailProviderKind::Gmail)
    {
        let (eligible, ineligible_reason) = google_people_eligibility(state, &account);
        let meta = people_meta.get(&account.id);
        let scope_status = if state.demo_mode {
            GooglePeopleScopeStatus::default()
        } else {
            state.gmail_provider.people_scope_status(&account.id)
        };
        let authorized = scope_status.any_granted();
        let enabled = meta.is_some_and(|m| m.enabled) && eligible && authorized;
        let synced_count = state
            .db
            .count_optional_source_contacts(ContactSource::People, Some(&account.id))
            .map_err(|_| "failed to count imported Google contacts".to_string())?;

        if !state.demo_mode
            && eligible
            && !authorized
            && !is_explicitly_disabled(meta)
            && !meta.is_some_and(|m| m.declined_at_signin)
        {
            reconnect_accounts.push(GoogleContactsReconnectAccount {
                account_id: account.id.clone(),
                email: account.email.clone(),
            });
        }

        google_people.push(GooglePeopleAccountStatus {
            account_id: account.id,
            email: account.email,
            eligible,
            ineligible_reason,
            enabled,
            authorized,
            saved_contacts_granted: scope_status.saved_contacts,
            synced_count,
            last_synced_at: meta.and_then(|m| m.last_synced_at.clone()),
            last_error: meta.and_then(|m| m.last_error.clone()),
        });
    }

    let google_contacts_reconnect_prompt = GoogleContactsReconnectPrompt {
        should_show: !state.demo_mode && !reconnect_dismissed && !reconnect_accounts.is_empty(),
        dismissed: reconnect_dismissed,
        accounts: reconnect_accounts,
    };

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
        google_contacts_reconnect_prompt,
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
// Google contacts (People API) — post-sign-in import, grant access, toggle, refresh
// ---------------------------------------------------------------------------

async fn sync_google_people_account_cards(
    state: &AppState,
    account: &Account,
    abort_if_disabled: bool,
) -> Result<usize, String> {
    let cards = state
        .gmail_provider
        .fetch_google_people_contacts(account)
        .await
        .map_err(format_people_error)?;

    // Guard against races where the user disconnected the account or turned Google contacts OFF
    // while the People API request was in flight.
    if state.db.get_account(&account.id).ok().flatten().is_none() {
        return Ok(0);
    }
    if abort_if_disabled && is_google_people_explicitly_disabled(&state.db, &account.id) {
        return Ok(0);
    }

    let now = Utc::now();
    let synced = state
        .db
        .replace_optional_contacts(
            ContactSource::People,
            std::slice::from_ref(&account.id),
            &cards,
            now.timestamp(),
        )
        .map_err(|_| "failed to store imported Google contacts".to_string())?;

    let mut meta = load_google_people_meta(&state.db);
    meta.insert(
        account.id.clone(),
        GooglePeopleAccountMeta {
            enabled: true,
            user_disabled: false,
            declined_at_signin: false,
            last_synced_at: Some(now.to_rfc3339()),
            last_error: None,
        },
    );
    save_google_people_meta(&state.db, &meta)?;
    tracing::debug!(synced_addresses = synced, "google contacts sync complete");
    Ok(synced)
}

/// Synchronously updates per-account Google contacts state right after Gmail sign-in finishes
/// (zero network calls) and returns `true` when a background import should be spawned.
///
/// - When at least one contacts scope is granted AND the user has not previously turned Google
///   contacts off for this account, turns Google contacts ON and returns `true`.
/// - When the user previously explicitly turned Google contacts off, keeps it OFF and returns `false`.
/// - When neither contacts scope is granted, records `declined_at_signin` (keeping status as
///   "Not granted" without triggering the existing-account upgrade banner) and returns `false`.
pub fn prepare_google_people_after_signin(state: &AppState, account_id: &str) -> bool {
    if state.demo_mode {
        return false;
    }
    let scope_status = state.gmail_provider.people_scope_status(account_id);
    let mut meta = load_google_people_meta(&state.db);
    let existing = meta.get(account_id).cloned();

    if scope_status.any_granted() {
        if is_explicitly_disabled(existing.as_ref()) {
            return false;
        }
        let prev_synced = existing.and_then(|m| m.last_synced_at);
        meta.insert(
            account_id.to_string(),
            GooglePeopleAccountMeta {
                enabled: true,
                user_disabled: false,
                declined_at_signin: false,
                last_synced_at: prev_synced,
                last_error: None,
            },
        );
        let _ = save_google_people_meta(&state.db, &meta);
        return true;
    }

    if !is_explicitly_disabled(existing.as_ref()) {
        let prev_synced = existing.and_then(|m| m.last_synced_at);
        meta.insert(
            account_id.to_string(),
            GooglePeopleAccountMeta {
                enabled: false,
                user_disabled: false,
                declined_at_signin: true,
                last_synced_at: prev_synced,
                last_error: None,
            },
        );
        let _ = save_google_people_meta(&state.db, &meta);
    }
    false
}

/// Runs the automatic post-sign-in Google contacts import in the background.
///
/// Any People API error (403, 429, 5xx, etc.) records `last_error` on the account, keeps any
/// earlier imported rows, and leaves the Gmail account connected.
pub async fn run_google_people_background_import(
    state: &AppState,
    sink: Option<&dyn HearthEventSink>,
    account: &Account,
) {
    run_google_people_background_import_with_reader(
        state,
        &NativeMacOsContactsReader,
        sink,
        account,
    )
    .await;
}

pub async fn run_google_people_background_import_with_reader(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
    sink: Option<&dyn HearthEventSink>,
    account: &Account,
) {
    if state.demo_mode {
        return;
    }
    if is_google_people_explicitly_disabled(&state.db, &account.id) {
        return;
    }
    if !state.gmail_provider.has_people_authorization(&account.id) {
        return;
    }

    let started_at = Utc::now();
    let sync_res = sync_google_people_account_cards(state, account, true).await;
    if let Some(s) = sink {
        emit_new_network_logs(state, s, started_at);
    }
    if let Err(err) = sync_res {
        // Only record the error if the account still exists and has not been disabled.
        let account_still_exists = state.db.get_account(&account.id).ok().flatten().is_some();
        if account_still_exists && !is_google_people_explicitly_disabled(&state.db, &account.id) {
            let mut updated_meta = load_google_people_meta(&state.db);
            let prev_synced = updated_meta
                .get(&account.id)
                .and_then(|m| m.last_synced_at.clone());
            updated_meta.insert(
                account.id.clone(),
                GooglePeopleAccountMeta {
                    enabled: true,
                    user_disabled: false,
                    declined_at_signin: false,
                    last_synced_at: prev_synced,
                    last_error: Some(err),
                },
            );
            let _ = save_google_people_meta(&state.db, &updated_meta);
        }
    }

    if let Some(s) = sink {
        if let Ok(status) = get_contact_sources_status_with_reader(state, reader) {
            s.emit_contact_sources_updated(status);
        }
    }
}

fn finish_status_with_event(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
    sink: Option<&dyn HearthEventSink>,
) -> Result<ContactSourcesStatus, String> {
    let status = get_contact_sources_status_with_reader(state, reader)?;
    if let Some(s) = sink {
        s.emit_contact_sources_updated(status.clone());
    }
    Ok(status)
}

/// Runs standalone Google contacts OAuth (`login_hint`, no `include_granted_scopes`) using
/// Hearth Mail's official OAuth client, verifies account email match, stores isolated People
/// tokens without altering Gmail mail tokens or signing the account out, then enables and imports.
pub async fn grant_google_people_contacts_access_with_deps<F>(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
    sink: Option<&dyn HearthEventSink>,
    account_id: String,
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

    let account = state
        .db
        .get_account(&trimmed_id)
        .map_err(|_| "failed to load account".to_string())?
        .ok_or_else(|| "Account not found.".to_string())?;
    let (eligible, reason) = google_people_eligibility(state, &account);
    if !eligible {
        return Err(reason
            .unwrap_or_else(|| "Google contacts are unavailable for this account.".to_string()));
    }

    let started_at = Utc::now();

    let session = state
        .gmail_provider
        .start_people_oauth(Some(&account.email))
        .await
        .map_err(format_people_error)?;

    let record_consent_error = |err_msg: String| {
        let mut meta = load_google_people_meta(&state.db);
        let prev = meta.get(&account.id).cloned().unwrap_or_default();
        meta.insert(
            account.id.clone(),
            GooglePeopleAccountMeta {
                enabled: prev.enabled,
                user_disabled: prev.user_disabled,
                declined_at_signin: prev.declined_at_signin,
                last_synced_at: prev.last_synced_at,
                last_error: Some(err_msg),
            },
        );
        let _ = save_google_people_meta(&state.db, &meta);
    };

    if let Err(err) = open_url(&session.authorize_url) {
        record_consent_error(err);
        return finish_status_with_event(state, reader, sink);
    }

    let verifier = session.code_verifier.clone();
    let cb_res = session.wait_for_callback(oauth_timeout).await;
    let exchange_res = match cb_res {
        Ok(cb) => {
            state
                .gmail_provider
                .exchange_people_code(
                    &account.id,
                    &account.email,
                    &cb.code,
                    &verifier,
                    &cb.redirect_uri,
                )
                .await
        }
        Err(err) => Err(err),
    };
    if let Some(s) = sink {
        emit_new_network_logs(state, s, started_at);
    }
    if let Err(err) = exchange_res {
        record_consent_error(format_people_error(err));
        return finish_status_with_event(state, reader, sink);
    }

    let sync_res = sync_google_people_account_cards(state, &account, false).await;
    if let Some(s) = sink {
        emit_new_network_logs(state, s, started_at);
    }
    if let Err(err) = sync_res {
        let mut meta = load_google_people_meta(&state.db);
        let prev_synced = meta.get(&account.id).and_then(|m| m.last_synced_at.clone());
        meta.insert(
            account.id.clone(),
            GooglePeopleAccountMeta {
                enabled: true,
                user_disabled: false,
                declined_at_signin: false,
                last_synced_at: prev_synced,
                last_error: Some(err),
            },
        );
        let _ = save_google_people_meta(&state.db, &meta);
    }

    finish_status_with_event(state, reader, sink)
}

/// Turns Google contacts ON (re-importing immediately without browser consent when scopes are
/// already granted, or running incremental consent only if the user previously turned it off and
/// isolated tokens were deleted) or OFF (deleting all `source = 'people'` rows and isolated People
/// tokens for `account_id`, while never touching Gmail mail tokens or revoking Google grants).
///
/// When contacts permission has never been granted ("Not granted"), turning the toggle ON does
/// NOT start an import; use `grant_google_people_contacts_access` instead.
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
            .map_err(|_| "failed to delete imported Google contacts".to_string())?;
        let _ = state.gmail_provider.delete_people_tokens(&trimmed_id);
        let mut meta = load_google_people_meta(&state.db);
        meta.insert(
            trimmed_id,
            GooglePeopleAccountMeta {
                enabled: false,
                user_disabled: true,
                declined_at_signin: false,
                last_synced_at: None,
                last_error: None,
            },
        );
        save_google_people_meta(&state.db, &meta)?;
        tracing::debug!(
            removed_addresses = deleted,
            "google contacts disabled and imported rows deleted"
        );
        return finish_status_with_event(state, reader, sink);
    }

    let account = state
        .db
        .get_account(&trimmed_id)
        .map_err(|_| "failed to load account".to_string())?
        .ok_or_else(|| "Account not found.".to_string())?;
    let (eligible, reason) = google_people_eligibility(state, &account);
    if !eligible {
        return Err(reason
            .unwrap_or_else(|| "Google contacts are unavailable for this account.".to_string()));
    }

    if !state.gmail_provider.has_people_authorization(&account.id) {
        if is_google_people_explicitly_disabled(&state.db, &account.id) {
            return grant_google_people_contacts_access_with_deps(
                state,
                reader,
                sink,
                account.id,
                open_url,
                oauth_timeout,
            )
            .await;
        }
        return Err(
            "Google contacts permission has not been granted. Use Grant access to connect."
                .to_string(),
        );
    }

    let started_at = Utc::now();
    let sync_res = sync_google_people_account_cards(state, &account, false).await;
    if let Some(s) = sink {
        emit_new_network_logs(state, s, started_at);
    }
    if let Err(err) = sync_res {
        let mut meta = load_google_people_meta(&state.db);
        let prev_synced = meta.get(&account.id).and_then(|m| m.last_synced_at.clone());
        meta.insert(
            account.id.clone(),
            GooglePeopleAccountMeta {
                enabled: false,
                user_disabled: false,
                declined_at_signin: false,
                last_synced_at: prev_synced,
                last_error: Some(err),
            },
        );
        let _ = save_google_people_meta(&state.db, &meta);
    }

    finish_status_with_event(state, reader, sink)
}

/// Refreshes saved Google Contacts for an already-enabled Gmail account.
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
        return Err(reason
            .unwrap_or_else(|| "Google contacts are unavailable for this account.".to_string()));
    }

    let meta = load_google_people_meta(&state.db);
    if !meta.get(&account.id).is_some_and(|m| m.enabled) {
        return Err("Google contacts are not enabled for this account.".to_string());
    }

    let started_at = Utc::now();
    let sync_res = sync_google_people_account_cards(state, &account, false).await;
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
                user_disabled: false,
                declined_at_signin: false,
                last_synced_at: prev_synced,
                last_error: Some(err),
            },
        );
        let _ = save_google_people_meta(&state.db, &updated_meta);
    }

    finish_status_with_event(state, reader, sink)
}

fn load_migrated_other_contacts_accounts(db: &Database) -> BTreeSet<String> {
    db.get_metadata(METADATA_OTHER_CONTACTS_CACHE_MIGRATED_ACCOUNTS_JSON)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_migrated_other_contacts_accounts(db: &Database, set: &BTreeSet<String>) {
    if let Ok(serialized) = serde_json::to_string(set) {
        let _ = db.set_metadata(
            METADATA_OTHER_CONTACTS_CACHE_MIGRATED_ACCOUNTS_JSON,
            &serialized,
        );
    }
}

/// Safe, idempotent migration cleaning up legacy Google Other Contacts entries from the derived
/// `contact_addresses` index after removing `contacts.other.readonly`.
///
/// Because earlier versions stored both saved Google Contacts and Google Other Contacts under
/// `source = 'people'`, provenance within `source = 'people'` is ambiguous:
/// - Accounts without `contacts.readonly` (for example, legacy grants holding only
///   `contacts.other.readonly`) have their `source = 'people'` rows purged locally while
///   preserving/recomputing mail-derived rows from `contact_events` and never touching macOS
///   Contacts or user-created data.
/// - Accounts with `contacts.readonly` and Google Contacts enabled perform a one-time refresh
///   from `/v1/people/me/connections` only (skipping when `local_only_mode` is on), which
///   replaces the derived `source = 'people'` cache with saved contacts only and cleanly drops
///   legacy Other Contacts-only rows without deleting saved contacts if offline.
/// - Accounts with Google Contacts disabled purge any leftover `source = 'people'` rows.
/// - Existing accounts are never disconnected and their Google authorization is never revoked.
pub async fn migrate_legacy_google_other_contacts_cache(
    state: &AppState,
    sink: Option<&dyn HearthEventSink>,
) {
    if state.demo_mode {
        return;
    }
    let Ok(accounts) = state.db.list_accounts() else {
        return;
    };
    let local_only = state
        .read_config()
        .map(|cfg| cfg.privacy.local_only_mode)
        .unwrap_or(false);
    let mut migrated = load_migrated_other_contacts_accounts(&state.db);
    let mut people_meta = load_google_people_meta(&state.db);
    let mut meta_changed = false;
    let mut migrated_changed = false;

    for account in accounts
        .into_iter()
        .filter(|a| a.provider == MailProviderKind::Gmail)
    {
        if migrated.contains(&account.id) {
            continue;
        }
        let cached_people_count = state
            .db
            .count_optional_source_contacts(ContactSource::People, Some(&account.id))
            .unwrap_or(0);
        if cached_people_count == 0 {
            migrated.insert(account.id);
            migrated_changed = true;
            continue;
        }

        let scope_status = state.gmail_provider.people_scope_status(&account.id);
        let is_enabled = people_meta
            .get(&account.id)
            .is_some_and(|m| m.enabled && !is_explicitly_disabled(Some(m)));

        if !scope_status.saved_contacts || !is_enabled {
            let _ = state
                .db
                .delete_optional_contact_source(ContactSource::People, Some(&account.id));
            if !scope_status.saved_contacts {
                if let Some(entry) = people_meta.get_mut(&account.id) {
                    if entry.enabled {
                        entry.enabled = false;
                        meta_changed = true;
                    }
                }
            }
            migrated.insert(account.id);
            migrated_changed = true;
            continue;
        }

        if local_only {
            continue;
        }

        let started_at = Utc::now();
        let refresh_ok = sync_google_people_account_cards(state, &account, true)
            .await
            .is_ok();
        if let Some(s) = sink {
            emit_new_network_logs(state, s, started_at);
        }
        if refresh_ok {
            migrated.insert(account.id);
            migrated_changed = true;
        }
    }

    if meta_changed {
        let _ = save_google_people_meta(&state.db, &people_meta);
    }
    if migrated_changed {
        save_migrated_other_contacts_accounts(&state.db, &migrated);
    }
}

/// Permanently dismisses the one-time "Reconnect to add your Google contacts" banner in
/// `app_metadata` ("Not now"). Never returns after relaunch.
pub fn dismiss_google_contacts_reconnect_banner_with_reader(
    state: &AppState,
    reader: &dyn MacOsContactsReader,
) -> Result<ContactSourcesStatus, String> {
    state
        .db
        .set_metadata(METADATA_GOOGLE_CONTACTS_RECONNECT_DISMISSED, "1")
        .map_err(|_| "failed to save Google contacts reconnect prompt preference".to_string())?;
    get_contact_sources_status_with_reader(state, reader)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_contact_sources_status(
    state: State<'_, AppState>,
) -> Result<ContactSourcesStatus, String> {
    state.ensure_storage_ready()?;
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
    state.ensure_storage_ready()?;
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
    state.ensure_storage_ready()?;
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
    state.ensure_storage_ready()?;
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
pub async fn grant_google_people_contacts_access(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<ContactSourcesStatus, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    grant_google_people_contacts_access_with_deps(
        &state,
        &NativeMacOsContactsReader,
        Some(&sink),
        account_id,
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
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    refresh_google_people_contacts_with_deps(
        &state,
        &NativeMacOsContactsReader,
        Some(&sink),
        account_id,
    )
    .await
}

#[tauri::command]
pub async fn dismiss_google_contacts_reconnect_banner(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ContactSourcesStatus, String> {
    state.ensure_storage_ready()?;
    let app_state = state.inner().clone();
    let status = tokio::task::spawn_blocking(move || {
        dismiss_google_contacts_reconnect_banner_with_reader(&app_state, &NativeMacOsContactsReader)
    })
    .await
    .map_err(|_| "dismiss Google contacts reconnect banner task failed".to_string())??;
    TauriEventSink::new(app).emit_contact_sources_updated(status.clone());
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{complete_gmail_oauth_and_emit, HearthEventSink};
    use crate::events::{
        ConfigUpdatedEvent, NetworkLoggedEvent, OAuthCompleteEvent, ProviderHealthEvent,
        SyncProgressEvent,
    };
    use chrono::Duration as ChronoDuration;
    use hearth_core::contact_index::ContactSearchRequest;
    use hearth_core::{InMemorySecretStore, SecretStore};
    use hearth_mail_gmail::oauth::{
        load_tokens_at_key, people_token_secret_key, save_tokens, save_tokens_at_key,
        token_secret_key, OAuthTokens, GMAIL_MODIFY_SCOPE, GOOGLE_PEOPLE_CONTACTS_SCOPE,
    };
    use hearth_mail_gmail::{GmailConfig, GmailOAuthClient, LegacyOAuthClientKind, GmailProvider};
    use hearth_ops::{OpEventSink, OpStatusEvent, ThreadUpdatedEvent};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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

    fn seed_gmail_account(state: &AppState, id: &str, email: &str, kind: LegacyOAuthClientKind) {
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
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "000000000000-synthetic.apps.googleusercontent.com".to_string(),
                    client_secret: None,
                }),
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
            LegacyOAuthClientKind::Hearth,
        );
        seed_gmail_account(
            &state,
            "acc-hearth",
            "alex.hearth@example.com",
            LegacyOAuthClientKind::Hearth,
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

        // Google contacts: eligible for BOTH BYO and built-in Hearth accounts (no BYO gating).
        assert_eq!(status.google_people.len(), 2);
        let byo = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo")
            .unwrap();
        assert!(byo.eligible);
        assert_eq!(byo.ineligible_reason, None);
        assert!(!byo.enabled);
        assert!(!byo.authorized);
        assert!(!byo.saved_contacts_granted);
        assert_eq!(byo.synced_count, 0);

        let hearth = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-hearth")
            .unwrap();
        assert!(hearth.eligible);
        assert_eq!(hearth.ineligible_reason, None);
        assert!(!hearth.enabled);
        assert!(!hearth.authorized);
        assert!(!hearth.saved_contacts_granted);

        // Both existing accounts lacking contacts scopes appear in the one-time reconnect banner.
        assert!(status.google_contacts_reconnect_prompt.should_show);
        assert!(!status.google_contacts_reconnect_prompt.dismissed);
        assert_eq!(status.google_contacts_reconnect_prompt.accounts.len(), 2);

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
            LegacyOAuthClientKind::Hearth,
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

    struct RecordingEventSink {
        contact_updates: Mutex<Vec<ContactSourcesStatus>>,
    }

    impl RecordingEventSink {
        fn new() -> Self {
            Self {
                contact_updates: Mutex::new(Vec::new()),
            }
        }
    }

    impl OpEventSink for RecordingEventSink {
        fn on_thread_updated(&self, _event: ThreadUpdatedEvent) {}
        fn on_op_status(&self, _event: OpStatusEvent) {}
    }

    impl HearthEventSink for RecordingEventSink {
        fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
        fn emit_network_logged(&self, _event: NetworkLoggedEvent) {}
        fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
        fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
        fn emit_contact_sources_updated(&self, status: ContactSourcesStatus) {
            self.contact_updates.lock().unwrap().push(status);
        }
    }

    fn seed_gmail_account_with_scope(
        state: &AppState,
        id: &str,
        email: &str,
        kind: LegacyOAuthClientKind,
        scope: Option<&str>,
    ) {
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
            scope: scope.map(ToString::to_string),
            expires_at: Some(now + ChronoDuration::minutes(30)),
            client_kind: kind,
        };
        save_tokens(state.secrets.as_ref(), id, &tokens).unwrap();
    }

    fn simulate_loopback_callback(authorize_url: &str, expected_login_hint: &str) {
        let parsed = Url::parse(authorize_url).unwrap();
        let mut redirect_uri = String::new();
        let mut state_param = String::new();
        let mut scope_param = String::new();
        let mut include_granted = String::new();
        let mut login_hint = String::new();
        for (k, v) in parsed.query_pairs() {
            match k.as_ref() {
                "redirect_uri" => redirect_uri = v.into_owned(),
                "state" => state_param = v.into_owned(),
                "scope" => scope_param = v.into_owned(),
                "include_granted_scopes" => include_granted = v.into_owned(),
                "login_hint" => login_hint = v.into_owned(),
                _ => {}
            }
        }
        assert!(
            include_granted.is_empty(),
            "desktop OAuth must not emit include_granted_scopes"
        );
        assert_eq!(login_hint, expected_login_hint);
        assert_eq!(scope_param, GOOGLE_PEOPLE_CONTACTS_SCOPE);
        assert!(!scope_param.contains("contacts.other.readonly"));

        std::thread::spawn(move || {
            let cb = Url::parse(&redirect_uri).unwrap();
            let host = format!("{}:{}", cb.host_str().unwrap(), cb.port().unwrap());
            let mut stream = std::net::TcpStream::connect(host).unwrap();
            let req = format!(
                "GET /oauth/callback?code=synthetic-auth-code&state={state_param} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(req.as_bytes());
        });
    }

    #[tokio::test]
    async fn google_people_incremental_consent_works_for_both_hearth_and_byo_and_deletes_on_disable(
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let active_email = Arc::new(Mutex::new("alex.hearth@example.com".to_string()));
        let server_email = Arc::clone(&active_email);

        listener.set_nonblocking(true).unwrap();
        let mock_server = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let email = server_email.lock().unwrap().clone();
                let body = if first_line.starts_with("POST /token") {
                    serde_json::json!({
                        "access_token": "synthetic-people-access",
                        "refresh_token": "synthetic-people-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_PEOPLE_CONTACTS_SCOPE
                    })
                    .to_string()
                } else if first_line.contains("/gmail/v1/users/me/profile") {
                    serde_json::json!({ "emailAddress": email, "historyId": "1" }).to_string()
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
                } else if first_line.contains("/v1/people/me") {
                    serde_json::json!({
                        "emailAddresses": [{ "value": email }]
                    })
                    .to_string()
                } else {
                    panic!("unexpected Google People request: {first_line}");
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
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                        .to_string(),
                    client_secret: Some("synthetic-hearth-secret".to_string()),
                }),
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
            LegacyOAuthClientKind::Hearth,
        );
        seed_gmail_account(
            &state,
            "acc-hearth",
            "alex.hearth@example.com",
            LegacyOAuthClientKind::Hearth,
        );

        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        // Built-in Hearth account: incremental consent succeeds and tags isolated token as Hearth!
        let original_hearth_mail_token = secrets
            .get_secret(&token_secret_key("acc-hearth"))
            .unwrap()
            .unwrap();
        let hearth_status = grant_google_people_contacts_access_with_deps(
            &state,
            &reader,
            None,
            "acc-hearth".to_string(),
            |url| {
                simulate_loopback_callback(url, "alex.hearth@example.com");
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();

        let hearth = hearth_status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-hearth")
            .unwrap();
        assert!(hearth.eligible);
        assert!(hearth.enabled);
        assert!(hearth.authorized);
        assert!(hearth.saved_contacts_granted);
        assert_eq!(hearth.synced_count, 2);
        assert_eq!(hearth.last_error, None);
        assert_eq!(
            secrets
                .get_secret(&token_secret_key("acc-hearth"))
                .unwrap()
                .unwrap(),
            original_hearth_mail_token,
            "main Hearth Gmail token must remain untouched"
        );
        let hearth_people_tokens =
            load_tokens_at_key(secrets.as_ref(), &people_token_secret_key("acc-hearth")).unwrap();
        assert_eq!(
            hearth_people_tokens.client_kind,
            LegacyOAuthClientKind::Hearth
        );

        // BYO account: capture original Gmail mail token to verify it is NEVER modified.
        *active_email.lock().unwrap() = "alex.byo@example.com".to_string();
        let original_gmail_token = secrets
            .get_secret(&token_secret_key("acc-byo"))
            .unwrap()
            .unwrap();

        let sink = RecordingEventSink::new();
        let status = grant_google_people_contacts_access_with_deps(
            &state,
            &reader,
            Some(&sink),
            "acc-byo".to_string(),
            |authorize_url| {
                simulate_loopback_callback(authorize_url, "alex.byo@example.com");
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();

        let byo = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo")
            .unwrap();
        assert!(byo.enabled);
        assert!(byo.authorized);
        assert!(byo.saved_contacts_granted);
        assert_eq!(byo.synced_count, 2);
        assert!(byo.last_synced_at.is_some());
        assert_eq!(byo.last_error, None);
        // Once both accounts are authorized, the reconnect banner hides automatically.
        assert!(!status.google_contacts_reconnect_prompt.should_show);
        assert!(status.google_contacts_reconnect_prompt.accounts.is_empty());

        // Main Gmail mail token is 100% untouched!
        assert_eq!(
            secrets
                .get_secret(&token_secret_key("acc-byo"))
                .unwrap()
                .unwrap(),
            original_gmail_token
        );
        let byo_people_tokens =
            load_tokens_at_key(secrets.as_ref(), &people_token_secret_key("acc-byo")).unwrap();
        assert_eq!(
            byo_people_tokens.client_kind,
            LegacyOAuthClientKind::Hearth
        );

        // Search returns imported People contacts with ZERO new network_log entries.
        let logs_before_search = state.db.list_network_log(50).unwrap();
        for entry in &logs_before_search {
            let json = serde_json::to_string(entry).unwrap();
            assert!(!json.contains("sam.saved@example.com"));
            assert!(!json.contains("riley.other@example.com"));
            assert!(!entry.path.contains('?'));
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
            Some(&sink),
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
        assert_eq!(
            state
                .db
                .count_optional_source_contacts(ContactSource::People, Some("acc-byo"))
                .unwrap(),
            0,
            "acc-byo People rows must be deleted"
        );
        assert_eq!(
            state
                .db
                .count_optional_source_contacts(ContactSource::People, Some("acc-hearth"))
                .unwrap(),
            2,
            "disabling acc-byo must NOT affect acc-hearth imported rows"
        );

        // Turning it back ON after isolated tokens were deleted runs incremental consent & re-imports!
        let reenabled = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            Some(&sink),
            "acc-byo".to_string(),
            true,
            |url| {
                simulate_loopback_callback(url, "alex.byo@example.com");
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        let byo_on_again = reenabled
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo")
            .unwrap();
        assert!(byo_on_again.enabled);
        assert!(byo_on_again.authorized);
        assert_eq!(byo_on_again.synced_count, 2);
        assert_eq!(
            sink.contact_updates.lock().unwrap().len(),
            3,
            "grant access, toggle off, and toggle on should each emit contact-sources-updated"
        );

        stop.store(true, Ordering::SeqCst);
        let _ = mock_server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn signin_with_contacts_scopes_auto_enables_and_imports_in_background_without_delaying_connected(
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (gate_tx, gate_rx) = std::sync::mpsc::channel::<()>();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);

        listener.set_nonblocking(true).unwrap();
        let mock_server = std::thread::spawn(move || {
            let mut gated = true;
            while !stop_flag.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                if gated {
                    let _ = gate_rx.recv();
                    gated = false;
                }
                let _ = stream.set_nonblocking(false);
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("/v1/people/me/connections") {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Avery Builtin", "metadata": { "primary": true } }],
                            "emailAddresses": [{ "value": "avery.builtin@example.com" }]
                        }]
                    })
                    .to_string()
                } else {
                    panic!("unexpected People API request: {first_line}");
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-bg-import-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let base = format!("http://{addr}");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                people_api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                        .to_string(),
                    client_secret: Some("synthetic-hearth-secret".to_string()),
                }),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        let full_scope = format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}");
        seed_gmail_account_with_scope(
            &state,
            "acc-builtin",
            "casey.builtin@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&full_scope),
        );
        let account = state.db.get_account("acc-builtin").unwrap().unwrap();
        let sink = Arc::new(RecordingEventSink::new());
        let emitted: Arc<Mutex<Option<OAuthCompleteEvent>>> = Arc::new(Mutex::new(None));
        let emitted_clone = Arc::clone(&emitted);

        // Connected event MUST fire immediately while People API server is still blocked on gate_tx!
        let handle = complete_gmail_oauth_and_emit(
            state.clone(),
            sink.clone(),
            Ok(account),
            Utc::now(),
            move |ev| {
                *emitted_clone.lock().unwrap() = Some(ev);
            },
        )
        .expect("background import task should be spawned");

        let ev = emitted
            .lock()
            .unwrap()
            .clone()
            .expect("connected event emitted immediately");
        assert_eq!(ev.status, "connected");
        assert!(
            !handle.is_finished(),
            "background import runs asynchronously after connected event"
        );

        // Release People API gate and wait for background import to finish.
        gate_tx.send(()).unwrap();
        handle.await.unwrap();

        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );
        let status = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        let entry = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-builtin")
            .unwrap();
        assert!(entry.enabled);
        assert!(entry.authorized);
        assert!(entry.saved_contacts_granted);
        assert_eq!(entry.synced_count, 1);
        assert_eq!(entry.last_error, None);
        assert!(
            !sink.contact_updates.lock().unwrap().is_empty(),
            "background import should emit contact-sources-updated"
        );

        // Toggle OFF deletes imported rows, preserves main token; turning back ON re-imports
        // immediately WITHOUT browser consent!
        let disabled = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-builtin".to_string(),
            false,
            |_| panic!("toggle off must not open browser"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let off = disabled
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-builtin")
            .unwrap();
        assert!(!off.enabled);
        assert!(off.authorized, "main token still has contacts scopes");
        assert_eq!(off.synced_count, 0);

        let browser_opened = AtomicBool::new(false);
        let reenabled = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-builtin".to_string(),
            true,
            |_| {
                browser_opened.store(true, Ordering::SeqCst);
                Ok(())
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(
            !browser_opened.load(Ordering::SeqCst),
            "re-enabling when main token already has contacts scopes must NOT open browser"
        );
        let on_again = reenabled
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-builtin")
            .unwrap();
        assert!(on_again.enabled);
        assert_eq!(on_again.synced_count, 1);

        stop.store(true, Ordering::SeqCst);
        let _ = mock_server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn signin_without_contacts_scopes_and_partial_and_legacy_empty_scope_behavior() {
        let dir = std::env::temp_dir().join(format!("hearth-granular-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        // 1. Account granted gmail.modify ONLY (declined both contacts scopes at sign-in).
        seed_gmail_account_with_scope(
            &state,
            "acc-none",
            "none@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(GMAIL_MODIFY_SCOPE),
        );
        let acct_none = state.db.get_account("acc-none").unwrap().unwrap();
        let sink = Arc::new(RecordingEventSink::new());
        let handle =
            complete_gmail_oauth_and_emit(state.clone(), sink, Ok(acct_none), Utc::now(), |ev| {
                assert_eq!(ev.status, "connected")
            });
        assert!(
            handle.is_none(),
            "no auto-import when contacts scopes were not granted"
        );

        let status = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        let none_status = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-none")
            .unwrap();
        assert!(none_status.eligible);
        assert!(!none_status.authorized);
        assert!(!none_status.enabled);
        assert!(!none_status.saved_contacts_granted);

        // Toggle ON when Not granted must NOT start an import or open browser (AC 3).
        let toggle_err = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-none".to_string(),
            true,
            |_| panic!("toggle on Not granted must not open browser"),
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(toggle_err.contains("Grant access"), "{toggle_err}");

        // 2. Saved contacts granted (contacts.readonly).
        seed_gmail_account_with_scope(
            &state,
            "acc-partial",
            "partial@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&format!(
                "{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}"
            )),
        );
        assert!(prepare_google_people_after_signin(&state, "acc-partial"));
        let status2 = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        let partial = status2
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-partial")
            .unwrap();
        assert!(partial.authorized);
        assert!(partial.enabled);
        assert!(partial.saved_contacts_granted);

        // 3. Legacy token with missing/empty scope -> treated as NOT granted (AC 13).
        seed_gmail_account_with_scope(
            &state,
            "acc-legacy-none",
            "legacy.none@example.com",
            LegacyOAuthClientKind::Hearth,
            None,
        );
        seed_gmail_account_with_scope(
            &state,
            "acc-legacy-empty",
            "legacy.empty@example.com",
            LegacyOAuthClientKind::Hearth,
            Some("   "),
        );
        let status3 = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        for id in ["acc-legacy-none", "acc-legacy-empty"] {
            let item = status3
                .google_people
                .iter()
                .find(|a| a.account_id == id)
                .unwrap();
            assert!(!item.authorized, "{id} should be Not granted");
            assert!(!item.saved_contacts_granted);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn user_disabled_contacts_not_reenabled_on_signin_or_upgrade() {
        let dir = std::env::temp_dir().join(format!("hearth-user-off-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        let full_scope = format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}");
        seed_gmail_account_with_scope(
            &state,
            "acc-disabled",
            "disabled@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&full_scope),
        );
        let _ = set_google_people_contacts_enabled_with_deps(
            &state,
            &reader,
            None,
            "acc-disabled".to_string(),
            false,
            |_| unreachable!(),
            Duration::from_secs(5),
        )
        .await
        .unwrap();

        // Simulate pre-upgrade OFF metadata (no `user_disabled` field in legacy JSON).
        seed_gmail_account_with_scope(
            &state,
            "acc-legacy-off",
            "legacy.off@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&full_scope),
        );
        let mut raw_map: serde_json::Map<String, serde_json::Value> = serde_json::from_str(
            &state
                .db
                .get_metadata(METADATA_GOOGLE_PEOPLE_ACCOUNTS_JSON)
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        raw_map.insert(
            "acc-legacy-off".to_string(),
            serde_json::json!({ "enabled": false, "last_synced_at": null, "last_error": null }),
        );
        state
            .db
            .set_metadata(
                METADATA_GOOGLE_PEOPLE_ACCOUNTS_JSON,
                &serde_json::Value::Object(raw_map).to_string(),
            )
            .unwrap();

        // Subsequent sign-in MUST NOT turn either account back ON.
        assert!(!prepare_google_people_after_signin(&state, "acc-disabled"));
        assert!(!prepare_google_people_after_signin(
            &state,
            "acc-legacy-off"
        ));

        let status = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        for id in ["acc-disabled", "acc-legacy-off"] {
            let item = status
                .google_people
                .iter()
                .find(|a| a.account_id == id)
                .unwrap();
            assert!(!item.enabled, "{id} must remain OFF");
        }
        assert!(status.google_contacts_reconnect_prompt.accounts.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reconnect_banner_lists_existing_accounts_and_dismiss_persists() {
        let dir = std::env::temp_dir().join(format!("hearth-banner-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        seed_gmail_account_with_scope(
            &state,
            "acc-old-hearth",
            "old.hearth@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(GMAIL_MODIFY_SCOPE),
        );
        seed_gmail_account_with_scope(
            &state,
            "acc-old-byo",
            "old.byo@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(GMAIL_MODIFY_SCOPE),
        );
        seed_gmail_account_with_scope(
            &state,
            "acc-has-scopes",
            "granted@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&format!(
                "{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}"
            )),
        );

        let before = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        assert!(before.google_contacts_reconnect_prompt.should_show);
        assert!(!before.google_contacts_reconnect_prompt.dismissed);
        let ids: Vec<&str> = before
            .google_contacts_reconnect_prompt
            .accounts
            .iter()
            .map(|a| a.account_id.as_str())
            .collect();
        assert!(ids.contains(&"acc-old-hearth"));
        assert!(ids.contains(&"acc-old-byo"));
        assert!(!ids.contains(&"acc-has-scopes"));

        let after = dismiss_google_contacts_reconnect_banner_with_reader(&state, &reader).unwrap();
        assert!(after.google_contacts_reconnect_prompt.dismissed);
        assert!(!after.google_contacts_reconnect_prompt.should_show);
        assert_eq!(
            state
                .db
                .get_metadata(METADATA_GOOGLE_CONTACTS_RECONNECT_DISMISSED)
                .unwrap()
                .as_deref(),
            Some("1")
        );

        // Relaunch / subsequent status read keeps the banner permanently hidden.
        let after_relaunch = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        assert!(after_relaunch.google_contacts_reconnect_prompt.dismissed);
        assert!(!after_relaunch.google_contacts_reconnect_prompt.should_show);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn background_import_errors_403_429_500_keep_earlier_rows_and_account_connected() {
        for status_code in [403u16, 429, 500] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let mock_server = std::thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf);
                    let body = r#"{"error":{"code":500,"message":"err"}}"#;
                    let resp = format!(
                        "HTTP/1.1 {status_code} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            });

            let dir = std::env::temp_dir()
                .join(format!("hearth-err-{status_code}-{}", uuid::Uuid::new_v4()));
            let secrets = Arc::new(InMemorySecretStore::new());
            let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
            let base = format!("http://{addr}");
            state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
                GmailConfig {
                    api_base_url: base.clone(),
                    people_api_base_url: base.clone(),
                    oauth_token_url: format!("{base}/token"),
                    hearth_oauth_client: Some(GmailOAuthClient {
                        client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                            .to_string(),
                        client_secret: Some("synthetic-hearth-secret".to_string()),
                    }),
                    ..GmailConfig::default()
                },
                secrets.clone(),
                Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                    state.db.clone(),
                )),
            ));
            let full_scope = format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}");
            seed_gmail_account_with_scope(
                &state,
                "acc-err",
                "err.user@example.com",
                LegacyOAuthClientKind::Hearth,
                Some(&full_scope),
            );
            // Seed an earlier imported row & last_synced_at.
            state
                .db
                .replace_optional_contacts(
                    ContactSource::People,
                    &["acc-err".to_string()],
                    &[OptionalContactCard {
                        display_name: Some("Existing Contact".to_string()),
                        emails: vec!["existing.contact@example.com".to_string()],
                    }],
                    Utc::now().timestamp(),
                )
                .unwrap();
            let mut initial_meta = BTreeMap::new();
            initial_meta.insert(
                "acc-err".to_string(),
                GooglePeopleAccountMeta {
                    enabled: true,
                    user_disabled: false,
                    declined_at_signin: false,
                    last_synced_at: Some("2026-01-01T00:00:00Z".to_string()),
                    last_error: None,
                },
            );
            save_google_people_meta(&state.db, &initial_meta).unwrap();

            let account = state.db.get_account("acc-err").unwrap().unwrap();
            let reader = FakeMacOsContactsReader::new(
                MacOsContactsPermission::NotDetermined,
                MacOsContactsPermission::NotDetermined,
                vec![],
            );
            run_google_people_background_import_with_reader(&state, &reader, None, &account).await;
            let _ = mock_server.join();

            // Account stays connected, earlier imported row & last_synced_at are preserved, error recorded.
            assert!(state.db.get_account("acc-err").unwrap().is_some());
            let status = get_contact_sources_status_with_reader(&state, &reader).unwrap();
            let item = status
                .google_people
                .iter()
                .find(|a| a.account_id == "acc-err")
                .unwrap();
            assert!(item.enabled);
            assert_eq!(
                item.synced_count, 1,
                "earlier row kept on HTTP {status_code}"
            );
            assert_eq!(item.last_synced_at.as_deref(), Some("2026-01-01T00:00:00Z"));
            let err = item.last_error.as_deref().expect("last_error recorded");
            assert!(
                err.contains(&status_code.to_string()),
                "error should mention {status_code}: {err}"
            );
            if status_code == 403 {
                assert!(
                    !err.contains("your Google Cloud project"),
                    "built-in client 403 must omit BYO Google Cloud project copy: {err}"
                );
            }

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn grant_access_different_account_stores_nothing_and_returns_exact_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        listener.set_nonblocking(true).unwrap();

        let mock_server = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.starts_with("POST /token") {
                    serde_json::json!({
                        "access_token": "wrong-account-access",
                        "refresh_token": "wrong-account-refresh",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_PEOPLE_CONTACTS_SCOPE
                    })
                    .to_string()
                } else if first_line.contains("/gmail/v1/users/me/profile") {
                    serde_json::json!({ "emailAddress": "someone.else@example.com" }).to_string()
                } else {
                    serde_json::json!({
                        "emailAddresses": [{ "value": "someone.else@example.com" }]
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

        let dir = std::env::temp_dir().join(format!("hearth-diff-acct-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let base = format!("http://{addr}");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                people_api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                        .to_string(),
                    client_secret: Some("synthetic-hearth-secret".to_string()),
                }),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_gmail_account_with_scope(
            &state,
            "acc-target",
            "target.user@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(GMAIL_MODIFY_SCOPE),
        );
        let original_main = secrets
            .get_secret(&token_secret_key("acc-target"))
            .unwrap()
            .unwrap();
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        let status = grant_google_people_contacts_access_with_deps(
            &state,
            &reader,
            None,
            "acc-target".to_string(),
            |url| {
                simulate_loopback_callback(url, "target.user@example.com");
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();

        let item = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-target")
            .unwrap();
        assert!(!item.authorized);
        assert!(!item.enabled);
        assert_eq!(item.synced_count, 0);
        assert_eq!(
            item.last_error.as_deref(),
            Some("Signed in as a different account")
        );
        assert!(!secrets
            .has_secret(&people_token_secret_key("acc-target"))
            .unwrap());
        assert_eq!(
            secrets
                .get_secret(&token_secret_key("acc-target"))
                .unwrap()
                .unwrap(),
            original_main
        );

        stop.store(true, Ordering::SeqCst);
        let _ = mock_server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn byo_upgrade_preserves_on_and_off_state_refresh_and_disconnect_cleanup() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        listener.set_nonblocking(true).unwrap();

        let mock_server = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("/v1/people/me/connections") {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Refreshed Saved" }],
                            "emailAddresses": [{ "value": "refreshed.saved@example.com" }]
                        }]
                    })
                    .to_string()
                } else {
                    panic!("unexpected People API request: {first_line}");
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-byo-upg-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let base = format!("http://{addr}");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                people_api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "000000000000-synthetic.apps.googleusercontent.com".to_string(),
                    client_secret: None,
                }),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_gmail_account(
            &state,
            "acc-byo-on",
            "byo.on@example.com",
            LegacyOAuthClientKind::Hearth,
        );
        seed_gmail_account(
            &state,
            "acc-byo-off",
            "byo.off@example.com",
            LegacyOAuthClientKind::Hearth,
        );
        // Existing BYO ON account has isolated People token + imported row + pre-upgrade metadata.
        save_tokens_at_key(
            secrets.as_ref(),
            &people_token_secret_key("acc-byo-on"),
            &OAuthTokens {
                access_token: "byo-people-access".to_string(),
                refresh_token: Some("byo-people-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some(GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()),
                expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
                client_kind: LegacyOAuthClientKind::Hearth,
            },
        )
        .unwrap();
        state
            .db
            .replace_optional_contacts(
                ContactSource::People,
                &["acc-byo-on".to_string()],
                &[OptionalContactCard {
                    display_name: Some("Pre Upgrade".to_string()),
                    emails: vec!["pre.upgrade@example.com".to_string()],
                }],
                Utc::now().timestamp(),
            )
            .unwrap();
        state
            .db
            .set_metadata(
                METADATA_GOOGLE_PEOPLE_ACCOUNTS_JSON,
                &serde_json::json!({
                    "acc-byo-on": { "enabled": true, "last_synced_at": "2026-01-01T00:00:00Z", "last_error": null },
                    "acc-byo-off": { "enabled": false, "last_synced_at": null, "last_error": null }
                })
                .to_string(),
            )
            .unwrap();

        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        let before = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        let on_item = before
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo-on")
            .unwrap();
        assert!(on_item.enabled);
        assert!(on_item.authorized);
        assert_eq!(on_item.synced_count, 1);

        let off_item = before
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo-off")
            .unwrap();
        assert!(!off_item.enabled);
        assert!(!before
            .google_contacts_reconnect_prompt
            .accounts
            .iter()
            .any(|a| a.account_id == "acc-byo-off"));

        // Refresh works for existing BYO ON account.
        let refreshed = refresh_google_people_contacts_with_deps(
            &state,
            &reader,
            None,
            "acc-byo-on".to_string(),
        )
        .await
        .unwrap();
        let on_refreshed = refreshed
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-byo-on")
            .unwrap();
        assert!(on_refreshed.enabled);
        assert_eq!(on_refreshed.synced_count, 1);
        assert_eq!(on_refreshed.last_error, None);

        // Disconnect removes People tokens, preference entry, and imported rows (AC 17).
        cleanup_account_contact_sources(&state, "acc-byo-on");
        assert!(!secrets
            .has_secret(&people_token_secret_key("acc-byo-on"))
            .unwrap());
        assert!(!load_google_people_meta(&state.db).contains_key("acc-byo-on"));
        assert_eq!(
            state
                .db
                .count_optional_source_contacts(ContactSource::People, Some("acc-byo-on"))
                .unwrap(),
            0
        );
        // Other account preference entry remains untouched.
        assert!(load_google_people_meta(&state.db).contains_key("acc-byo-off"));

        stop.store(true, Ordering::SeqCst);
        let _ = mock_server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn grant_access_missing_refresh_token_keeps_existing_isolated_or_records_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        listener.set_nonblocking(true).unwrap();

        let mock_server = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.starts_with("POST /token") {
                    // Response deliberately omits `refresh_token`.
                    serde_json::json!({
                        "access_token": "synthetic-no-refresh-access",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                        "scope": GOOGLE_PEOPLE_CONTACTS_SCOPE
                    })
                    .to_string()
                } else if first_line.contains("/v1/people/me/connections") {
                    serde_json::json!({
                        "connections": [{
                            "names": [{ "displayName": "Kept Refresh" }],
                            "emailAddresses": [{ "value": "kept.refresh@example.com" }]
                        }]
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "emailAddresses": [{ "value": "refresh.case@example.com" }]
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

        let dir = std::env::temp_dir().join(format!("hearth-noref-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let base = format!("http://{addr}");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                people_api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                        .to_string(),
                    client_secret: Some("synthetic-hearth-secret".to_string()),
                }),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_gmail_account_with_scope(
            &state,
            "acc-noref",
            "refresh.case@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(GMAIL_MODIFY_SCOPE),
        );
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );

        // 1. With NO existing isolated People token -> fails cleanly, stores nothing, records last_error.
        let status_fail = grant_google_people_contacts_access_with_deps(
            &state,
            &reader,
            None,
            "acc-noref".to_string(),
            |url| {
                simulate_loopback_callback(url, "refresh.case@example.com");
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        let failed_item = status_fail
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-noref")
            .unwrap();
        assert!(!failed_item.authorized);
        assert!(failed_item.last_error.is_some());
        assert!(!secrets
            .has_secret(&people_token_secret_key("acc-noref"))
            .unwrap());

        // 2. With an existing isolated People token -> reuses its refresh_token and succeeds!
        save_tokens_at_key(
            secrets.as_ref(),
            &people_token_secret_key("acc-noref"),
            &OAuthTokens {
                access_token: "old-isolated-access".to_string(),
                refresh_token: Some("existing-isolated-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some(GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()),
                expires_at: Some(Utc::now() + ChronoDuration::minutes(30)),
                client_kind: LegacyOAuthClientKind::Hearth,
            },
        )
        .unwrap();
        let status_ok = grant_google_people_contacts_access_with_deps(
            &state,
            &reader,
            None,
            "acc-noref".to_string(),
            |url| {
                simulate_loopback_callback(url, "refresh.case@example.com");
                Ok(())
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        let ok_item = status_ok
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-noref")
            .unwrap();
        assert!(ok_item.enabled);
        assert!(ok_item.authorized);
        assert!(ok_item.saved_contacts_granted);
        assert_eq!(ok_item.last_error, None);
        assert_eq!(ok_item.synced_count, 1);
        let stored_people =
            load_tokens_at_key(secrets.as_ref(), &people_token_secret_key("acc-noref")).unwrap();
        assert_eq!(
            stored_people.refresh_token.as_deref(),
            Some("existing-isolated-refresh")
        );

        stop.store(true, Ordering::SeqCst);
        let _ = mock_server.join();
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
            LegacyOAuthClientKind::Hearth,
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

    #[test]
    fn legacy_byo_gmail_account_is_ineligible_for_google_contacts() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-contacts-legacy-byo-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        seed_gmail_account(
            &state,
            "acc-legacy-byo",
            "legacy@example.com",
            LegacyOAuthClientKind::BringYourOwn,
        );
        let reader = FakeMacOsContactsReader::new(
            MacOsContactsPermission::NotDetermined,
            MacOsContactsPermission::NotDetermined,
            vec![],
        );
        let status = get_contact_sources_status_with_reader(&state, &reader).unwrap();
        let gmail = status
            .google_people
            .iter()
            .find(|a| a.account_id == "acc-legacy-byo")
            .expect("legacy Gmail account should appear in status");
        assert!(!gmail.eligible, "legacy BYO account must not be eligible");
        assert!(!gmail.authorized);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn legacy_other_contacts_migration_cleans_stale_entries_while_preserving_saved_and_mail_contacts(
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let saw_other_contacts = Arc::new(AtomicBool::new(false));
        let saw_other_clone = Arc::clone(&saw_other_contacts);
        listener.set_nonblocking(true).unwrap();

        let mock_server = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.contains("/v1/otherContacts") {
                    saw_other_clone.store(true, Ordering::SeqCst);
                }
                let body = serde_json::json!({
                    "connections": [{
                        "names": [{ "displayName": "Saved Friend" }],
                        "emailAddresses": [{ "value": "saved.friend@example.com" }]
                    }]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "hearth-other-contacts-mig-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let base = format!("http://{addr}");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base.clone(),
                people_api_base_url: base.clone(),
                oauth_token_url: format!("{base}/token"),
                hearth_oauth_client: Some(GmailOAuthClient {
                    client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                        .to_string(),
                    client_secret: Some("synthetic-hearth-secret".to_string()),
                }),
                ..GmailConfig::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));

        // Account A: legacy broad token with both contacts.readonly + legacy contacts.other.readonly
        let legacy_broad = format!(
            "{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE} https://www.googleapis.com/auth/contacts.other.readonly"
        );
        seed_gmail_account_with_scope(
            &state,
            "acc-broad",
            "broad@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&legacy_broad),
        );
        // Account B: legacy token with ONLY gmail.modify + contacts.other.readonly (no saved contacts)
        let legacy_other_only =
            format!("{GMAIL_MODIFY_SCOPE} https://www.googleapis.com/auth/contacts.other.readonly");
        seed_gmail_account_with_scope(
            &state,
            "acc-other-only",
            "otheronly@example.com",
            LegacyOAuthClientKind::Hearth,
            Some(&legacy_other_only),
        );

        let now_ts = Utc::now().timestamp();
        // Seed both saved and legacy Other Contacts under source = 'people' for Account A & B
        state
            .db
            .replace_optional_contacts(
                ContactSource::People,
                &["acc-broad".to_string()],
                &[
                    OptionalContactCard {
                        display_name: Some("Saved Friend".to_string()),
                        emails: vec!["saved.friend@example.com".to_string()],
                    },
                    OptionalContactCard {
                        display_name: Some("Stale Other".to_string()),
                        emails: vec!["stale.other@example.com".to_string()],
                    },
                ],
                now_ts,
            )
            .unwrap();
        state
            .db
            .replace_optional_contacts(
                ContactSource::People,
                &["acc-other-only".to_string()],
                &[OptionalContactCard {
                    display_name: Some("Other Only Legacy".to_string()),
                    emails: vec!["other.legacy@example.com".to_string()],
                }],
                now_ts,
            )
            .unwrap();
        // Also seed a macOS Contact to verify migration never deletes non-People contacts.
        state
            .db
            .replace_optional_contacts(
                ContactSource::Contacts,
                &["acc-broad".to_string(), "acc-other-only".to_string()],
                &[OptionalContactCard {
                    display_name: Some("Local Mac Friend".to_string()),
                    emails: vec!["mac.friend@example.com".to_string()],
                }],
                now_ts,
            )
            .unwrap();

        let mut meta = BTreeMap::new();
        meta.insert(
            "acc-broad".to_string(),
            GooglePeopleAccountMeta {
                enabled: true,
                ..Default::default()
            },
        );
        meta.insert(
            "acc-other-only".to_string(),
            GooglePeopleAccountMeta {
                enabled: true,
                ..Default::default()
            },
        );
        save_google_people_meta(&state.db, &meta).unwrap();

        migrate_legacy_google_other_contacts_cache(&state, None).await;

        assert!(
            !saw_other_contacts.load(Ordering::SeqCst),
            "migration must never request /v1/otherContacts"
        );
        // Neither account is disconnected or revoked.
        assert!(state.db.get_account("acc-broad").unwrap().is_some());
        assert!(state.db.get_account("acc-other-only").unwrap().is_some());
        // Account A retains saved Google Contact and drops stale Other Contact.
        assert_eq!(
            state
                .db
                .count_optional_source_contacts(ContactSource::People, Some("acc-broad"))
                .unwrap(),
            1
        );
        let broad_saved = state
            .db
            .search_contacts(&ContactSearchRequest {
                query: "saved.friend".to_string(),
                from_account_id: "acc-broad".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(broad_saved.len(), 1);
        let broad_stale = state
            .db
            .search_contacts(&ContactSearchRequest {
                query: "stale.other".to_string(),
                from_account_id: "acc-broad".to_string(),
                ..Default::default()
            })
            .unwrap();
        assert!(broad_stale.is_empty());

        // Account B (no contacts.readonly) purged legacy People entries & disabled Google People.
        assert_eq!(
            state
                .db
                .count_optional_source_contacts(ContactSource::People, Some("acc-other-only"))
                .unwrap(),
            0
        );
        // macOS Contacts preserved untouched!
        assert_eq!(
            state
                .db
                .count_optional_source_contacts(ContactSource::Contacts, None)
                .unwrap(),
            1
        );

        stop.store(true, Ordering::SeqCst);
        let _ = mock_server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
