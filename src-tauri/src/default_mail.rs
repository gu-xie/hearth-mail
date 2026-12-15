//! OS default mail app (`mailto:`) status inspection and registration commands.
//!
//! Structured with `cfg`-gated platform implementations so Windows (#100) can slot in cleanly
//! later without touching macOS logic.

use serde::{Deserialize, Serialize};

/// Expected macOS bundle identifier for Hearth Mail (`src-tauri/tauri.conf.json`).
pub const HEARTH_BUNDLE_ID: &str = "com.hearthmail.app";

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

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::DefaultMailAppStatus;

    // Non-macOS stub. Windows Default Programs / `ms-settings:defaultapps` support lands with or
    // after the Windows installer (#100).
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
}
