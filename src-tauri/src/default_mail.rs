//! OS default mail app (`mailto:`) status inspection and registration commands.
//!
//! Structured with `cfg`-gated platform implementations so Windows (#100) can slot in cleanly
//! later without touching macOS logic.

use serde::{Deserialize, Serialize};

/// Expected macOS bundle identifier for Hearth Mail (`src-tauri/tauri.conf.json`).
pub const HEARTH_BUNDLE_ID: &str = "com.hearthmail.app";

/// Windows Default Programs registry subkey (strictly under `HKEY_CURRENT_USER`).
pub const WINDOWS_REGISTERED_APPLICATIONS_KEY: &str = r"Software\RegisteredApplications";
/// Windows application display name registered under Default Programs.
pub const WINDOWS_APP_NAME: &str = "Hearth Mail";
/// Windows application description registered under Default Programs.
pub const WINDOWS_APP_DESCRIPTION: &str = "Hearth Mail desktop email client";
/// Windows Default Programs capabilities key (strictly under `HKEY_CURRENT_USER`).
pub const WINDOWS_CAPABILITIES_KEY: &str = r"Software\Hearth Mail\Capabilities";
/// Windows Default Programs URLAssociations key (strictly under `HKEY_CURRENT_USER`).
pub const WINDOWS_URL_ASSOCIATIONS_KEY: &str = r"Software\Hearth Mail\Capabilities\URLAssociations";
/// Hearth Mail's per-user Windows ProgID for `mailto:` links.
pub const WINDOWS_MAILTO_PROG_ID: &str = "HearthMail.mailto";
/// Hearth Mail's per-user ProgID class key (strictly under `HKEY_CURRENT_USER`).
pub const WINDOWS_PROG_ID_KEY: &str = r"Software\Classes\HearthMail.mailto";
/// Hearth Mail's per-user ProgID DefaultIcon key (strictly under `HKEY_CURRENT_USER`).
pub const WINDOWS_PROG_ID_DEFAULT_ICON_KEY: &str = r"Software\Classes\HearthMail.mailto\DefaultIcon";
/// Hearth Mail's per-user ProgID open command key (strictly under `HKEY_CURRENT_USER`).
pub const WINDOWS_PROG_ID_COMMAND_KEY: &str =
    r"Software\Classes\HearthMail.mailto\shell\open\command";
/// Windows shell `UserChoice` key recording the user's chosen `mailto:` ProgID.
pub const WINDOWS_USER_CHOICE_MAILTO_KEY: &str =
    r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\mailto\UserChoice";
/// Windows Settings URI for Default Apps (generic fallback, e.g. Windows 10).
pub const WINDOWS_DEFAULT_APPS_SETTINGS_URI: &str = "ms-settings:defaultapps";
/// Windows 11 Settings deep-link URI targeting Hearth Mail's per-user HKCU RegisteredApplications entry.
pub const WINDOWS_DEFAULT_APPS_HEARTH_URI: &str =
    "ms-settings:defaultapps?registeredAppUser=Hearth%20Mail";

/// Returns the ordered Windows Default Apps `ms-settings:` URIs to try when opening Settings:
/// Hearth Mail's per-user Default Apps page first (Windows 11; ignored gracefully on Windows 10),
/// falling back to the generic Default Apps page if launching the deep-link fails.
pub fn windows_default_apps_uri_candidates() -> [&'static str; 2] {
    [
        WINDOWS_DEFAULT_APPS_HEARTH_URI,
        WINDOWS_DEFAULT_APPS_SETTINGS_URI,
    ]
}

/// A single `REG_SZ` entry written strictly under `HKEY_CURRENT_USER` for Windows Default Programs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsRegistryEntry {
    /// Subkey path relative to `HKEY_CURRENT_USER` (never `HKLM`, never `Software\Classes\mailto`).
    pub subkey: String,
    /// Value name (`""` represents the key's `(Default)` value).
    pub value_name: String,
    /// `REG_SZ` string value.
    pub value_data: String,
}

/// Builds the complete, deterministic HKCU-only registry entries for Windows Default Programs
/// registration of Hearth Mail as a selectable `mailto:` handler.
///
/// Never writes `HKCU\Software\Classes\mailto` or any `HKLM` key.
pub fn windows_default_mail_registry_entries(exe_path: &str) -> Vec<WindowsRegistryEntry> {
    let exe = exe_path.trim().trim_matches('"');
    vec![
        WindowsRegistryEntry {
            subkey: WINDOWS_REGISTERED_APPLICATIONS_KEY.to_string(),
            value_name: WINDOWS_APP_NAME.to_string(),
            value_data: WINDOWS_CAPABILITIES_KEY.to_string(),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_CAPABILITIES_KEY.to_string(),
            value_name: "ApplicationName".to_string(),
            value_data: WINDOWS_APP_NAME.to_string(),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_CAPABILITIES_KEY.to_string(),
            value_name: "ApplicationDescription".to_string(),
            value_data: WINDOWS_APP_DESCRIPTION.to_string(),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_URL_ASSOCIATIONS_KEY.to_string(),
            value_name: "mailto".to_string(),
            value_data: WINDOWS_MAILTO_PROG_ID.to_string(),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_PROG_ID_KEY.to_string(),
            value_name: String::new(),
            value_data: "Hearth Mail URL".to_string(),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_PROG_ID_KEY.to_string(),
            value_name: "URL Protocol".to_string(),
            value_data: String::new(),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_PROG_ID_DEFAULT_ICON_KEY.to_string(),
            value_name: String::new(),
            value_data: format!("\"{exe}\",0"),
        },
        WindowsRegistryEntry {
            subkey: WINDOWS_PROG_ID_COMMAND_KEY.to_string(),
            value_name: String::new(),
            value_data: format!("\"{exe}\" \"%1\""),
        },
    ]
}

/// Builds a [`DefaultMailAppStatus`] from Windows `UserChoice` `ProgId` and optional friendly name.
pub fn build_windows_status_from_prog_id(
    prog_id: Option<String>,
    friendly_name: Option<String>,
) -> DefaultMailAppStatus {
    let current_handler_id = non_empty_trimmed(prog_id);
    let is_default = current_handler_id
        .as_deref()
        .is_some_and(|id| id.eq_ignore_ascii_case(WINDOWS_MAILTO_PROG_ID));

    let cleaned_name = non_empty_trimmed(friendly_name).filter(|name| !name.starts_with('@'));
    let current_handler_name = if is_default {
        Some(WINDOWS_APP_NAME.to_string())
    } else {
        cleaned_name
    };

    DefaultMailAppStatus {
        supported: true,
        is_default,
        current_handler_name,
        current_handler_id,
    }
}

/// Current OS default `mailto:` handler status exposed to Settings → Accounts & Connections.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefaultMailAppStatus {
    /// Whether this platform currently supports inspecting/setting the default mail app.
    pub supported: bool,
    /// Whether Hearth Mail is currently the OS default handler for `mailto:`.
    pub is_default: bool,
    /// Human-readable display name of the current default `mailto:` handler (e.g. `"Mail"`), if known.
    pub current_handler_name: Option<String>,
    /// Platform identifier of the current default handler (bundle ID on macOS), if known.
    pub current_handler_id: Option<String>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Default, Deserialize)]
struct PlatformProbe {
    current_handler_name: Option<String>,
    current_handler_id: Option<String>,
    own_bundle_id: Option<String>,
}

fn non_empty_trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn build_status_from_probe(probe: PlatformProbe) -> DefaultMailAppStatus {
    let current_handler_id = non_empty_trimmed(probe.current_handler_id);
    let current_handler_name = non_empty_trimmed(probe.current_handler_name);
    let own_bundle_id = non_empty_trimmed(probe.own_bundle_id);

    let is_default = current_handler_id.as_deref().is_some_and(|handler_id| {
        handler_id.eq_ignore_ascii_case(HEARTH_BUNDLE_ID)
            || own_bundle_id
                .as_deref()
                .is_some_and(|own| handler_id.eq_ignore_ascii_case(own))
    });

    DefaultMailAppStatus {
        supported: true,
        is_default,
        current_handler_name,
        current_handler_id,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_char, CStr};

    use super::{build_status_from_probe, DefaultMailAppStatus, PlatformProbe};

    extern "C" {
        fn hearth_macos_get_default_mail_app_json(out_error: *mut *mut c_char) -> *mut c_char;
        fn hearth_macos_set_default_mail_app(out_error: *mut *mut c_char) -> bool;
        fn hearth_macos_default_mail_free_string(ptr: *mut c_char);
    }

    fn take_ffi_string(ptr: *mut c_char) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let s = unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned();
        unsafe { hearth_macos_default_mail_free_string(ptr) };
        Some(s)
    }

    pub fn get_status() -> Result<DefaultMailAppStatus, String> {
        let mut err_ptr: *mut c_char = std::ptr::null_mut();
        let json_ptr = unsafe { hearth_macos_get_default_mail_app_json(&mut err_ptr) };
        let err_msg = take_ffi_string(err_ptr);
        let Some(json_str) = take_ffi_string(json_ptr) else {
            return Err(
                err_msg.unwrap_or_else(|| "Failed to inspect the default mail app".to_string())
            );
        };
        let probe: PlatformProbe = serde_json::from_str(&json_str)
            .map_err(|_| "Failed to decode default mail app status".to_string())?;
        Ok(build_status_from_probe(probe))
    }

    pub fn set_default() -> Result<DefaultMailAppStatus, String> {
        let mut err_ptr: *mut c_char = std::ptr::null_mut();
        let ok = unsafe { hearth_macos_set_default_mail_app(&mut err_ptr) };
        let err_msg = take_ffi_string(err_ptr);
        if !ok {
            return Err(
                err_msg.unwrap_or_else(|| "Could not set Hearth Mail as default".to_string())
            );
        }
        get_status()
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE, REG_SZ,
    };
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    use super::{
        build_windows_status_from_prog_id, windows_default_apps_uri_candidates,
        windows_default_mail_registry_entries, DefaultMailAppStatus, WINDOWS_USER_CHOICE_MAILTO_KEY,
    };

    fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_reg_sz(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
        let subkey_w = to_wide_nul(subkey);
        let value_name_w = (!value_name.is_empty()).then(|| to_wide_nul(value_name));
        let value_name_ptr = value_name_w.as_ref().map_or(null(), Vec::as_ptr);

        let mut hkey: HKEY = null_mut();
        let open_rc =
            unsafe { RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) };
        if open_rc != ERROR_SUCCESS {
            return None;
        }

        let mut value_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let query_rc = unsafe {
            RegQueryValueExW(
                hkey,
                value_name_ptr,
                null(),
                &mut value_type,
                null_mut(),
                &mut byte_len,
            )
        };
        if query_rc != ERROR_SUCCESS || value_type != REG_SZ || byte_len == 0 || byte_len > 65_536 {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            return None;
        }

        let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
        let mut read_len = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let read_rc = unsafe {
            RegQueryValueExW(
                hkey,
                value_name_ptr,
                null(),
                &mut value_type,
                buf.as_mut_ptr().cast::<u8>(),
                &mut read_len,
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if read_rc != ERROR_SUCCESS || value_type != REG_SZ {
            return None;
        }

        let u16_len = (read_len as usize) / std::mem::size_of::<u16>();
        let mut slice = &buf[..u16_len.min(buf.len())];
        while slice.last() == Some(&0) {
            slice = &slice[..slice.len() - 1];
        }
        Some(String::from_utf16_lossy(slice))
    }

    fn write_hkcu_reg_sz(subkey: &str, value_name: &str, value_data: &str) -> Result<(), String> {
        let subkey_w = to_wide_nul(subkey);
        let value_name_w = (!value_name.is_empty()).then(|| to_wide_nul(value_name));
        let value_name_ptr = value_name_w.as_ref().map_or(null(), Vec::as_ptr);
        let data_w = to_wide_nul(value_data);
        let cb_data = (data_w.len() * std::mem::size_of::<u16>()) as u32;

        let mut hkey: HKEY = null_mut();
        let create_rc = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                null(),
                0,
                KEY_WRITE,
                null(),
                &mut hkey,
                null_mut(),
            )
        };
        if create_rc != ERROR_SUCCESS {
            return Err(format!(
                "Failed to open HKCU\\{subkey} (Win32 error {create_rc})"
            ));
        }

        let set_rc = unsafe {
            RegSetValueExW(
                hkey,
                value_name_ptr,
                0,
                REG_SZ,
                data_w.as_ptr().cast::<u8>(),
                cb_data,
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if set_rc != ERROR_SUCCESS {
            return Err(format!(
                "Failed to write HKCU\\{subkey} value (Win32 error {set_rc})"
            ));
        }
        Ok(())
    }

    /// Idempotently registers Hearth Mail under HKCU Default Programs so it appears as a
    /// selectable `mailto:` handler in Windows Settings -> Default apps (even outside NSIS).
    pub fn ensure_registered() -> Result<(), String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed to locate Hearth Mail executable: {e}"))?;
        let exe_str = exe.to_string_lossy();
        for entry in windows_default_mail_registry_entries(&exe_str) {
            write_hkcu_reg_sz(&entry.subkey, &entry.value_name, &entry.value_data)?;
        }
        Ok(())
    }

    fn lookup_prog_id_friendly_name(prog_id: &str) -> Option<String> {
        let app_subkey = format!(r"Software\Classes\{prog_id}\Application");
        let class_subkey = format!(r"Software\Classes\{prog_id}");
        for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            if let Some(name) = read_reg_sz(root, &app_subkey, "ApplicationName")
                .filter(|s| !s.trim().is_empty() && !s.trim().starts_with('@'))
            {
                return Some(name);
            }
            if let Some(name) = read_reg_sz(root, &class_subkey, "")
                .filter(|s| !s.trim().is_empty() && !s.trim().starts_with('@'))
            {
                return Some(name);
            }
        }
        None
    }

    pub fn get_status() -> Result<DefaultMailAppStatus, String> {
        let prog_id = read_reg_sz(HKEY_CURRENT_USER, WINDOWS_USER_CHOICE_MAILTO_KEY, "ProgId");
        let friendly_name = prog_id
            .as_deref()
            .and_then(lookup_prog_id_friendly_name);
        Ok(build_windows_status_from_prog_id(prog_id, friendly_name))
    }

    fn launch_settings_uri(uri: &str) -> bool {
        let verb = to_wide_nul("open");
        let target = to_wide_nul(uri);
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        result as usize > 32
    }

    pub fn set_default() -> Result<DefaultMailAppStatus, String> {
        let _ = ensure_registered();
        let opened = windows_default_apps_uri_candidates()
            .into_iter()
            .any(launch_settings_uri);
        if !opened {
            return Err("Could not open Windows Default Apps settings.".to_string());
        }
        get_status()
    }
}

#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
mod platform {
    use super::DefaultMailAppStatus;

    pub fn get_status() -> Result<DefaultMailAppStatus, String> {
        Ok(DefaultMailAppStatus {
            supported: false,
            is_default: false,
            current_handler_name: None,
            current_handler_id: None,
        })
    }

    pub fn set_default() -> Result<DefaultMailAppStatus, String> {
        Err("Setting the default mail app is not supported on this platform yet.".to_string())
    }
}

/// Ensures per-user OS registration is present at startup (Windows HKCU Default Programs; no-op elsewhere).
pub fn ensure_registered_on_startup() {
    #[cfg(target_os = "windows")]
    {
        if let Err(err) = platform::ensure_registered() {
            tracing::warn!("Windows Default Programs registration skipped: {err}");
        }
    }
}

/// Reads the current OS default handler for `mailto:` without prompting.
#[tauri::command]
pub async fn get_default_mail_app_status() -> Result<DefaultMailAppStatus, String> {
    tokio::task::spawn_blocking(platform::get_status)
        .await
        .map_err(|e| format!("Failed to check default mail app: {e}"))?
}

/// Requests the OS to set Hearth Mail as the default handler for `mailto:` (prompting the user on
/// macOS 12+) and returns the updated live status once the OS completion handler returns.
#[tauri::command]
pub async fn set_default_mail_app() -> Result<DefaultMailAppStatus, String> {
    tokio::task::spawn_blocking(platform::set_default)
        .await
        .map_err(|e| format!("Failed to update default mail app: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_hearth_bundle_id_as_default() {
        let status = build_status_from_probe(PlatformProbe {
            current_handler_name: Some("Hearth Mail".to_string()),
            current_handler_id: Some("com.hearthmail.app".to_string()),
            own_bundle_id: Some("com.hearthmail.app".to_string()),
        });
        assert!(status.supported);
        assert!(status.is_default);
        assert_eq!(status.current_handler_name.as_deref(), Some("Hearth Mail"));
        assert_eq!(
            status.current_handler_id.as_deref(),
            Some("com.hearthmail.app")
        );
    }

    #[test]
    fn recognizes_other_mail_app_as_not_default() {
        let status = build_status_from_probe(PlatformProbe {
            current_handler_name: Some("Mail".to_string()),
            current_handler_id: Some("com.apple.mail".to_string()),
            own_bundle_id: Some("com.hearthmail.app".to_string()),
        });
        assert!(status.supported);
        assert!(!status.is_default);
        assert_eq!(status.current_handler_name.as_deref(), Some("Mail"));
        assert_eq!(status.current_handler_id.as_deref(), Some("com.apple.mail"));
    }

    #[test]
    fn handles_unbundled_dev_own_bundle_id_and_case_insensitive_match() {
        let status = build_status_from_probe(PlatformProbe {
            current_handler_name: Some("Hearth Mail".to_string()),
            current_handler_id: Some("COM.HEARTHMAIL.APP".to_string()),
            own_bundle_id: None,
        });
        assert!(status.is_default);

        let unknown = build_status_from_probe(PlatformProbe {
            current_handler_name: Some("   ".to_string()),
            current_handler_id: None,
            own_bundle_id: None,
        });
        assert!(!unknown.is_default);
        assert_eq!(unknown.current_handler_name, None);
        assert_eq!(unknown.current_handler_id, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_status_probe_succeeds_without_prompting() {
        let status = platform::get_status().expect("status probe should succeed on macOS");
        assert!(status.supported);
    }

    #[test]
    fn windows_registration_entries_use_hkcu_default_programs_and_never_touch_mailto_class_or_hklm() {
        let exe = r"C:\Users\alex\AppData\Local\Hearth Mail\hearth-mail.exe";
        let entries = windows_default_mail_registry_entries(exe);

        assert!(entries.iter().any(|e| {
            e.subkey == WINDOWS_REGISTERED_APPLICATIONS_KEY
                && e.value_name == "Hearth Mail"
                && e.value_data == WINDOWS_CAPABILITIES_KEY
        }));
        assert!(entries.iter().any(|e| {
            e.subkey == WINDOWS_CAPABILITIES_KEY
                && e.value_name == "ApplicationName"
                && e.value_data == "Hearth Mail"
        }));
        assert!(entries.iter().any(|e| {
            e.subkey == WINDOWS_CAPABILITIES_KEY
                && e.value_name == "ApplicationDescription"
                && !e.value_data.is_empty()
        }));
        assert!(entries.iter().any(|e| {
            e.subkey == WINDOWS_URL_ASSOCIATIONS_KEY
                && e.value_name == "mailto"
                && e.value_data == WINDOWS_MAILTO_PROG_ID
        }));
        assert!(entries.iter().any(|e| {
            e.subkey == WINDOWS_PROG_ID_COMMAND_KEY
                && e.value_name.is_empty()
                && e.value_data == format!("\"{exe}\" \"%1\"")
        }));

        // Strict invariants: never write Software\Classes\mailto or HKLM.
        for entry in &entries {
            let lower = entry.subkey.to_ascii_lowercase();
            assert!(
                !lower.starts_with("hklm") && !lower.contains("hkey_local_machine"),
                "must never target HKLM: {}",
                entry.subkey
            );
            assert!(
                lower != r"software\classes\mailto"
                    && !lower.starts_with(r"software\classes\mailto\"),
                "must never write Software\\Classes\\mailto directly: {}",
                entry.subkey
            );
        }
    }

    #[test]
    fn windows_nsis_hooks_and_overlay_register_and_clean_up_hkcu_only() {
        let hooks = include_str!("../nsis/default-mail-hooks.nsh");
        assert!(hooks.contains("!macro NSIS_HOOK_POSTINSTALL"));
        assert!(hooks.contains("!macro NSIS_HOOK_POSTUNINSTALL"));
        assert!(hooks.contains(r#"WriteRegStr HKCU "Software\RegisteredApplications" "Hearth Mail" "Software\Hearth Mail\Capabilities""#));
        assert!(hooks.contains(r#"WriteRegStr HKCU "Software\Hearth Mail\Capabilities\URLAssociations" "mailto" "HearthMail.mailto""#));
        assert!(hooks.contains(r#"WriteRegStr HKCU "Software\Classes\HearthMail.mailto\shell\open\command""#));
        assert!(hooks.contains(r#"DeleteRegValue HKCU "Software\RegisteredApplications" "Hearth Mail""#));
        assert!(hooks.contains(r#"DeleteRegKey HKCU "Software\Hearth Mail\Capabilities""#));
        assert!(hooks.contains(r#"DeleteRegKey HKCU "Software\Classes\HearthMail.mailto""#));

        // Ensure NSIS hooks never write HKLM, SHCTX, or Software\Classes\mailto.
        for line in hooks.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with(';') {
                continue;
            }
            assert!(!trimmed.contains("HKLM"), "NSIS hook must not touch HKLM: {trimmed}");
            assert!(!trimmed.contains("SHCTX"), "NSIS hook must target HKCU explicitly: {trimmed}");
            assert!(
                !trimmed.to_ascii_lowercase().contains(r"software\classes\mailto"),
                "NSIS hook must never write Software\\Classes\\mailto directly: {trimmed}"
            );
        }

        // Verify Windows config overlay points to the hook and disables Tauri's direct mailto registry write.
        let win_conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json"))
                .expect("valid tauri.windows.conf.json");
        assert_eq!(
            win_conf["bundle"]["windows"]["nsis"]["installerHooks"],
            "nsis/default-mail-hooks.nsh"
        );
        assert_eq!(
            win_conf["plugins"]["deep-link"]["desktop"],
            serde_json::json!([])
        );
    }

    #[test]
    fn windows_status_interprets_user_choice_prog_id_and_filters_indirect_names() {
        let hearth = build_windows_status_from_prog_id(
            Some("hearthmail.mailto".to_string()),
            None,
        );
        assert!(hearth.supported);
        assert!(hearth.is_default);
        assert_eq!(hearth.current_handler_name.as_deref(), Some("Hearth Mail"));
        assert_eq!(
            hearth.current_handler_id.as_deref(),
            Some("hearthmail.mailto")
        );

        let outlook = build_windows_status_from_prog_id(
            Some("Outlook.URL.mailto.15".to_string()),
            Some("Outlook".to_string()),
        );
        assert!(outlook.supported);
        assert!(!outlook.is_default);
        assert_eq!(outlook.current_handler_name.as_deref(), Some("Outlook"));
        assert_eq!(
            outlook.current_handler_id.as_deref(),
            Some("Outlook.URL.mailto.15")
        );

        let indirect = build_windows_status_from_prog_id(
            Some("AppX12345".to_string()),
            Some("@%ProgramFiles%\\WindowsApps\\Mail\\mail.dll,-100".to_string()),
        );
        assert!(indirect.supported);
        assert!(!indirect.is_default);
        assert_eq!(indirect.current_handler_name, None);
        assert_eq!(indirect.current_handler_id.as_deref(), Some("AppX12345"));

        let unknown = build_windows_status_from_prog_id(None, None);
        assert!(unknown.supported);
        assert!(!unknown.is_default);
        assert_eq!(unknown.current_handler_name, None);
        assert_eq!(unknown.current_handler_id, None);
    }

    #[test]
    fn windows_default_apps_deep_link_targets_registered_hkcu_app_with_fallback() {
        let uris = windows_default_apps_uri_candidates();
        assert_eq!(
            uris,
            [
                "ms-settings:defaultapps?registeredAppUser=Hearth%20Mail",
                "ms-settings:defaultapps",
            ]
        );
        assert_eq!(
            uris[0],
            format!(
                "{}?registeredAppUser={}",
                WINDOWS_DEFAULT_APPS_SETTINGS_URI,
                WINDOWS_APP_NAME.replace(' ', "%20")
            )
        );
    }
}
