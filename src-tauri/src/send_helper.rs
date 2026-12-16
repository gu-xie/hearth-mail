//! Cross-platform OS background send helper registration (macOS LaunchAgent via `SMAppService`
//! and Windows Task Scheduler logon task) with mockable abstraction for tests (ACs 97–99, 103, 105, 106).
//!
//! Security & test hygiene invariants:
//! - Zero secrets, passwords, tokens, or mail content in plists, task XML, or logs.
//! - Windows tasks run with `InteractiveToken` / `LeastPrivilege` (no stored password, runs only
//!   when the user is signed in) and `WakeToRun = false` (never wakes a sleeping PC).
//! - Tests and demo mode ALWAYS inject [`MockSendHelperRegistration`] and never touch real macOS
//!   Login Items (`SMAppService`) or Windows Task Scheduler.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Bundled macOS LaunchAgent plist filename inside `Contents/Library/LaunchAgents/`.
pub const MACOS_LAUNCH_AGENT_PLIST_NAME: &str = "com.hearthmail.app.sendhelper.plist";
/// macOS LaunchAgent label inside the bundled plist.
pub const MACOS_LAUNCH_AGENT_LABEL: &str = "com.hearthmail.app.sendhelper";
/// Windows per-user Task Scheduler task name (removed by NSIS uninstall hook).
pub const WINDOWS_TASK_NAME: &str = "Hearth Mail scheduled send";
/// CLI flag passed to the signed Hearth Mail executable in headless background-send mode.
pub const BACKGROUND_SEND_ARG: &str = "--background-send";
/// `app_metadata` key tracking whether the one-time "Off in system settings" notification was shown.
pub const METADATA_SEND_HELPER_DISABLED_NOTIFIED: &str = "send_helper_disabled_notified";

/// Wire enum matching `BackgroundSendHelperState` in `src/contracts/types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundSendHelperState {
    Registered,
    DisabledByUser,
    DisabledInOs,
    Unsupported,
    Error,
}

/// Wire payload matching `BackgroundSendHelperStatus` in `src/contracts/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackgroundSendHelperStatus {
    /// `"macos"`, `"windows"`, or `"other"`.
    pub platform: String,
    pub enabled: bool,
    pub state: BackgroundSendHelperState,
    pub registered: bool,
    pub os_disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl BackgroundSendHelperStatus {
    pub fn registered(platform: &str, enabled: bool) -> Self {
        Self {
            platform: platform.to_string(),
            enabled,
            state: BackgroundSendHelperState::Registered,
            registered: true,
            os_disabled: false,
            detail: None,
        }
    }

    pub fn disabled_by_user(platform: &str) -> Self {
        Self {
            platform: platform.to_string(),
            enabled: false,
            state: BackgroundSendHelperState::DisabledByUser,
            registered: false,
            os_disabled: false,
            detail: None,
        }
    }

    pub fn disabled_in_os(platform: &str, enabled: bool, detail: Option<String>) -> Self {
        Self {
            platform: platform.to_string(),
            enabled,
            state: BackgroundSendHelperState::DisabledInOs,
            registered: false,
            os_disabled: true,
            detail,
        }
    }

    pub fn unsupported(platform: &str, enabled: bool, detail: Option<String>) -> Self {
        Self {
            platform: platform.to_string(),
            enabled,
            state: BackgroundSendHelperState::Unsupported,
            registered: false,
            os_disabled: false,
            detail,
        }
    }

    pub fn error(platform: &str, enabled: bool, detail: String) -> Self {
        Self {
            platform: platform.to_string(),
            enabled,
            state: BackgroundSendHelperState::Error,
            registered: false,
            os_disabled: false,
            detail: Some(detail),
        }
    }
}

/// Injectable OS registration abstraction for the background send helper.
pub trait SendHelperRegistration: Send + Sync {
    fn platform_name(&self) -> &'static str;

    fn query_status(&self, enabled_in_config: bool) -> BackgroundSendHelperStatus;

    fn register(&self) -> BackgroundSendHelperStatus;

    fn unregister(&self) -> BackgroundSendHelperStatus;

    fn open_system_settings(&self) -> Result<(), String>;

    /// Best-effort wake trigger on platforms with a 5-minute repeat interval (Windows Task Scheduler)
    /// when the user quits with a scheduled send due within the next few minutes.
    fn kick_background_helper(&self) {}

    /// Reconciles OS registration with `config.sending.background_send_helper_enabled`.
    ///
    /// - When `enabled_in_config == false`: unregisters the OS helper (AC 99).
    /// - When `enabled_in_config == true`: leaves `DisabledInOs` untouched so Hearth respects the
    ///   user's OS toggle and surfaces "Off in system settings" (AC 105); otherwise registers if
    ///   not yet registered.
    fn sync_with_config(&self, enabled_in_config: bool) -> BackgroundSendHelperStatus {
        if !enabled_in_config {
            return self.unregister();
        }
        let current = self.query_status(true);
        match current.state {
            BackgroundSendHelperState::Registered
            | BackgroundSendHelperState::DisabledInOs
            | BackgroundSendHelperState::Unsupported => current,
            BackgroundSendHelperState::DisabledByUser | BackgroundSendHelperState::Error => {
                self.register()
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Pure cross-platform mappers, Windows Task Scheduler XML builder & parser
// ---------------------------------------------------------------------------

/// Maps macOS `SMAppService` C-bridge status codes into [`BackgroundSendHelperStatus`].
pub fn map_macos_sm_status(
    code: i32,
    enabled_in_config: bool,
    detail: Option<String>,
) -> BackgroundSendHelperStatus {
    match code {
        1 => BackgroundSendHelperStatus::registered("macos", enabled_in_config),
        2 => {
            if enabled_in_config {
                BackgroundSendHelperStatus::disabled_in_os(
                    "macos",
                    true,
                    detail.or_else(|| {
                        Some("Background helper is turned off in System Settings -> Login Items.".to_string())
                    }),
                )
            } else {
                BackgroundSendHelperStatus::disabled_by_user("macos")
            }
        }
        0 => {
            if enabled_in_config {
                BackgroundSendHelperStatus {
                    platform: "macos".to_string(),
                    enabled: true,
                    state: BackgroundSendHelperState::DisabledByUser,
                    registered: false,
                    os_disabled: false,
                    detail,
                }
            } else {
                BackgroundSendHelperStatus::disabled_by_user("macos")
            }
        }
        3 => BackgroundSendHelperStatus::unsupported(
            "macos",
            enabled_in_config,
            detail.or_else(|| {
                Some("Background helper plist is not bundled in this build.".to_string())
            }),
        ),
        -1 => BackgroundSendHelperStatus::unsupported(
            "macos",
            enabled_in_config,
            detail.or_else(|| {
                Some("Background helper requires the installed Hearth Mail app on macOS 13 or later.".to_string())
            }),
        ),
        _ => BackgroundSendHelperStatus::error(
            "macos",
            enabled_in_config,
            detail.unwrap_or_else(|| "Unable to query macOS Login Items status.".to_string()),
        ),
    }
}

/// Escapes special XML characters for safe embedding inside Task Scheduler XML elements.
pub fn xml_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Builds the Windows Task Scheduler XML definition for `"Hearth Mail scheduled send"`.
///
/// Properties enforced for ACs 97, 98, 101, 103:
/// - Trigger: `LogonTrigger` with 5-minute repetition (`PT5M`, `StopAtDurationEnd=false`), plus
///   optional `EventTrigger` on `Microsoft-Windows-Power-Troubleshooter` Event ID `1` for fast
///   wake-from-sleep dispatch.
/// - Principal: `InteractiveToken` + `LeastPrivilege` (per-user, NO stored password, runs only
///   when the user is signed in).
/// - Settings: `Hidden=true`, `WakeToRun=false`, `StartWhenAvailable=true`,
///   `DisallowStartIfOnBatteries=false`, `StopIfGoingOnBatteries=false`,
///   `MultipleInstancesPolicy=IgnoreNew`, `ExecutionTimeLimit=PT10M`.
/// - Action: `<Command>{exe_path}</Command><Arguments>--background-send</Arguments>`.
pub fn build_windows_task_xml(exe_path: &str, include_wake_trigger: bool) -> String {
    let escaped_exe = xml_escape(exe_path.trim());
    let wake_trigger = if include_wake_trigger {
        r#"    <EventTrigger>
      <Enabled>true</Enabled>
      <Subscription>&lt;QueryList&gt;&lt;Query Id="0" Path="System"&gt;&lt;Select Path="System"&gt;*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]&lt;/Select&gt;&lt;/Query&gt;&lt;/QueryList&gt;</Subscription>
    </EventTrigger>
"#
    } else {
        ""
    };

    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Sends scheduled Hearth Mail messages in the background while Hearth Mail is closed.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <Enabled>true</Enabled>
    </LogonTrigger>
{wake_trigger}  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{escaped_exe}</Command>
      <Arguments>{BACKGROUND_SEND_ARG}</Arguments>
    </Exec>
  </Actions>
</Task>
"#
    )
}

/// Parsed representation of `schtasks.exe /Query /TN "Hearth Mail scheduled send" /XML`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowsTaskQueryState {
    Enabled {
        command: Option<String>,
        arguments: Option<String>,
    },
    Disabled {
        command: Option<String>,
        arguments: Option<String>,
    },
    Malformed,
}

fn extract_xml_tag_value(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].trim().to_string())
}

fn extract_xml_section<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(&xml[start..end])
}

/// Parses the XML returned by `schtasks.exe /Query /TN ... /XML`.
///
/// Inspects `<Settings><Enabled>...</Enabled></Settings>` specifically so trigger-level `<Enabled>`
/// tags cannot mask a task disabled in Task Scheduler / Windows Startup Apps.
pub fn parse_windows_task_query_xml(xml: &str) -> WindowsTaskQueryState {
    let trimmed = xml.trim();
    if trimmed.is_empty() || !trimmed.contains("<Task") {
        return WindowsTaskQueryState::Malformed;
    }

    let command = extract_xml_tag_value(trimmed, "Command");
    let arguments = extract_xml_tag_value(trimmed, "Arguments");

    let settings_enabled = extract_xml_section(trimmed, "Settings")
        .and_then(|section| extract_xml_tag_value(section, "Enabled"));

    match settings_enabled
        .as_deref()
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("false") => WindowsTaskQueryState::Disabled { command, arguments },
        // Task Scheduler defaults `<Enabled>` in `<Settings>` to true when omitted.
        Some("true") | None => WindowsTaskQueryState::Enabled { command, arguments },
        Some(_) => WindowsTaskQueryState::Malformed,
    }
}

/// Decodes raw bytes from `schtasks.exe` stdout/stderr (handles UTF-16 LE BOM, UTF-8 BOM, and UTF-8).
pub fn decode_windows_command_output(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len() >= 2 {
        let u16s: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_le_bytes(pair))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 2 {
        let u16s: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_be_bytes(pair))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    let stripped = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(stripped).into_owned()
}

/// Encodes an XML string as UTF-16 LE with BOM for `schtasks.exe /Create /XML`.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub fn encode_utf16_le_with_bom(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + text.len() * 2);
    out.push(0xFF);
    out.push(0xFE);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

// ---------------------------------------------------------------------------
// Production OS implementation
// ---------------------------------------------------------------------------

/// Production OS background send helper manager.
#[derive(Debug, Default)]
pub struct OsSendHelperRegistration;

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use std::ffi::{c_char, CStr, CString};

    extern "C" {
        fn hearth_macos_send_helper_status(plist_name: *const c_char) -> i32;
        fn hearth_macos_send_helper_register(
            plist_name: *const c_char,
            err_buf: *mut c_char,
            err_buf_len: usize,
        ) -> i32;
        fn hearth_macos_send_helper_unregister(
            plist_name: *const c_char,
            err_buf: *mut c_char,
            err_buf_len: usize,
        ) -> i32;
        fn hearth_macos_send_helper_open_login_items() -> bool;
    }

    fn plist_cstr() -> CString {
        CString::new(MACOS_LAUNCH_AGENT_PLIST_NAME).expect("static plist name has no NUL")
    }

    fn read_err_buf(buf: &[c_char]) -> Option<String> {
        let s = unsafe { CStr::from_ptr(buf.as_ptr()) }
            .to_string_lossy()
            .trim()
            .to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    pub fn query_status(enabled_in_config: bool) -> BackgroundSendHelperStatus {
        let plist = plist_cstr();
        let code = unsafe { hearth_macos_send_helper_status(plist.as_ptr()) };
        map_macos_sm_status(code, enabled_in_config, None)
    }

    pub fn register() -> BackgroundSendHelperStatus {
        let plist = plist_cstr();
        let mut err_buf = [0 as c_char; 512];
        let code = unsafe {
            hearth_macos_send_helper_register(plist.as_ptr(), err_buf.as_mut_ptr(), err_buf.len())
        };
        map_macos_sm_status(code, true, read_err_buf(&err_buf))
    }

    pub fn unregister() -> BackgroundSendHelperStatus {
        let plist = plist_cstr();
        let mut err_buf = [0 as c_char; 512];
        let code = unsafe {
            hearth_macos_send_helper_unregister(plist.as_ptr(), err_buf.as_mut_ptr(), err_buf.len())
        };
        if code == 0 || code == 3 || code == -1 {
            return BackgroundSendHelperStatus::disabled_by_user("macos");
        }
        map_macos_sm_status(code, false, read_err_buf(&err_buf))
    }

    pub fn open_system_settings() -> Result<(), String> {
        let opened = unsafe { hearth_macos_send_helper_open_login_items() };
        if opened {
            Ok(())
        } else {
            Err("Could not open macOS Login Items settings.".to_string())
        }
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Output};
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn run_schtasks(args: &[&str]) -> Result<Output, String> {
        Command::new("schtasks.exe")
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to run schtasks.exe: {e}"))
    }

    fn is_task_not_found_output(stderr: &str) -> bool {
        let lower = stderr.to_ascii_lowercase();
        lower.contains("cannot find")
            || lower.contains("does not exist")
            || lower.contains("not found")
    }

    fn current_exe_string() -> Result<String, String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Could not resolve Hearth Mail executable path: {e}"))?;
        Ok(exe.display().to_string())
    }

    pub fn query_status(enabled_in_config: bool) -> BackgroundSendHelperStatus {
        let output = match run_schtasks(&["/Query", "/TN", WINDOWS_TASK_NAME, "/XML"]) {
            Ok(out) => out,
            Err(err) => {
                return BackgroundSendHelperStatus::error("windows", enabled_in_config, err);
            }
        };

        if !output.status.success() {
            let stderr = decode_windows_command_output(&output.stderr);
            if is_task_not_found_output(&stderr) {
                return if enabled_in_config {
                    BackgroundSendHelperStatus {
                        platform: "windows".to_string(),
                        enabled: true,
                        state: BackgroundSendHelperState::DisabledByUser,
                        registered: false,
                        os_disabled: false,
                        detail: None,
                    }
                } else {
                    BackgroundSendHelperStatus::disabled_by_user("windows")
                };
            }
            return BackgroundSendHelperStatus::error(
                "windows",
                enabled_in_config,
                format!("Could not query Windows scheduled task: {}", stderr.trim()),
            );
        }

        let xml = decode_windows_command_output(&output.stdout);
        match parse_windows_task_query_xml(&xml) {
            WindowsTaskQueryState::Enabled { .. } => {
                BackgroundSendHelperStatus::registered("windows", enabled_in_config)
            }
            WindowsTaskQueryState::Disabled { .. } => {
                if enabled_in_config {
                    BackgroundSendHelperStatus::disabled_in_os(
                        "windows",
                        true,
                        Some("Background helper is disabled in Windows Task Scheduler / Startup settings.".to_string()),
                    )
                } else {
                    BackgroundSendHelperStatus::disabled_by_user("windows")
                }
            }
            WindowsTaskQueryState::Malformed => BackgroundSendHelperStatus::error(
                "windows",
                enabled_in_config,
                "Unexpected XML returned when querying Windows scheduled task.".to_string(),
            ),
        }
    }

    fn create_task_from_xml(xml: &str) -> Result<(), String> {
        let temp_path =
            std::env::temp_dir().join(format!("hearth-send-task-{}.xml", uuid::Uuid::new_v4()));
        let encoded = encode_utf16_le_with_bom(xml);
        std::fs::write(&temp_path, &encoded)
            .map_err(|e| format!("Failed writing temporary task XML: {e}"))?;

        let path_str = temp_path.to_string_lossy().into_owned();
        let output = run_schtasks(&[
            "/Create",
            "/TN",
            WINDOWS_TASK_NAME,
            "/XML",
            path_str.as_str(),
            "/F",
        ]);
        let _ = std::fs::remove_file(&temp_path);

        let output = output?;
        if output.status.success() {
            Ok(())
        } else {
            let stderr = decode_windows_command_output(&output.stderr);
            let stdout = decode_windows_command_output(&output.stdout);
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            Err(format!("schtasks /Create failed: {detail}"))
        }
    }

    pub fn register() -> BackgroundSendHelperStatus {
        let exe = match current_exe_string() {
            Ok(exe) => exe,
            Err(err) => return BackgroundSendHelperStatus::error("windows", true, err),
        };

        let xml_with_wake = build_windows_task_xml(&exe, true);
        if create_task_from_xml(&xml_with_wake).is_ok() {
            return BackgroundSendHelperStatus::registered("windows", true);
        }

        // Fallback: register with LogonTrigger only if EventTrigger is blocked by local policy.
        let xml_logon_only = build_windows_task_xml(&exe, false);
        match create_task_from_xml(&xml_logon_only) {
            Ok(()) => BackgroundSendHelperStatus::registered("windows", true),
            Err(err) => BackgroundSendHelperStatus::error("windows", true, err),
        }
    }

    pub fn unregister() -> BackgroundSendHelperStatus {
        let output = match run_schtasks(&["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]) {
            Ok(out) => out,
            Err(err) => return BackgroundSendHelperStatus::error("windows", false, err),
        };
        if output.status.success() {
            return BackgroundSendHelperStatus::disabled_by_user("windows");
        }
        let stderr = decode_windows_command_output(&output.stderr);
        if is_task_not_found_output(&stderr) {
            BackgroundSendHelperStatus::disabled_by_user("windows")
        } else {
            BackgroundSendHelperStatus::error(
                "windows",
                false,
                format!("Could not remove Windows scheduled task: {}", stderr.trim()),
            )
        }
    }

    fn to_wide_nul(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn launch_target(target: &str) -> bool {
        let verb = to_wide_nul("open");
        let wide_target = to_wide_nul(target);
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                verb.as_ptr(),
                wide_target.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        result as usize > 32
    }

    pub fn open_system_settings() -> Result<(), String> {
        if launch_target("ms-settings:startupapps") || launch_target("taskschd.msc") {
            Ok(())
        } else {
            Err("Could not open Windows Startup Apps or Task Scheduler settings.".to_string())
        }
    }

    pub fn kick_background_helper() {
        let _ = Command::new("schtasks.exe")
            .args(["/Run", "/TN", WINDOWS_TASK_NAME])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
}

impl SendHelperRegistration for OsSendHelperRegistration {
    fn platform_name(&self) -> &'static str {
        #[cfg(target_os = "macos")]
        {
            "macos"
        }
        #[cfg(target_os = "windows")]
        {
            "windows"
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            "other"
        }
    }

    fn query_status(&self, enabled_in_config: bool) -> BackgroundSendHelperStatus {
        #[cfg(target_os = "macos")]
        {
            macos_impl::query_status(enabled_in_config)
        }
        #[cfg(target_os = "windows")]
        {
            windows_impl::query_status(enabled_in_config)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            BackgroundSendHelperStatus::unsupported(
                "other",
                enabled_in_config,
                Some("Background send helper is available on macOS and Windows.".to_string()),
            )
        }
    }

    fn register(&self) -> BackgroundSendHelperStatus {
        #[cfg(target_os = "macos")]
        {
            macos_impl::register()
        }
        #[cfg(target_os = "windows")]
        {
            windows_impl::register()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            BackgroundSendHelperStatus::unsupported(
                "other",
                true,
                Some("Background send helper is available on macOS and Windows.".to_string()),
            )
        }
    }

    fn unregister(&self) -> BackgroundSendHelperStatus {
        #[cfg(target_os = "macos")]
        {
            macos_impl::unregister()
        }
        #[cfg(target_os = "windows")]
        {
            windows_impl::unregister()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            BackgroundSendHelperStatus::disabled_by_user("other")
        }
    }

    fn open_system_settings(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            macos_impl::open_system_settings()
        }
        #[cfg(target_os = "windows")]
        {
            windows_impl::open_system_settings()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Err(
                "Background send helper OS settings are available on macOS and Windows."
                    .to_string(),
            )
        }
    }

    fn kick_background_helper(&self) {
        #[cfg(target_os = "windows")]
        {
            windows_impl::kick_background_helper();
        }
    }
}

// ---------------------------------------------------------------------------
// Mock implementation for tests, demo mode, and --smoke-test
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct MockSendHelperInner {
    platform: &'static str,
    registered: bool,
    os_disabled: bool,
    unsupported: bool,
    error_detail: Option<String>,
    register_calls: usize,
    unregister_calls: usize,
    open_settings_calls: usize,
    kick_calls: usize,
}

/// Deterministic in-memory mock for [`SendHelperRegistration`] used in tests and demo mode.
#[derive(Debug)]
pub struct MockSendHelperRegistration {
    inner: Mutex<MockSendHelperInner>,
}

impl Default for MockSendHelperRegistration {
    fn default() -> Self {
        let platform = if cfg!(target_os = "windows") {
            "windows"
        } else if cfg!(target_os = "macos") {
            "macos"
        } else {
            "other"
        };
        Self::new_for_platform(platform, true)
    }
}

impl MockSendHelperRegistration {
    pub fn new_for_platform(platform: &'static str, initially_registered: bool) -> Self {
        Self {
            inner: Mutex::new(MockSendHelperInner {
                platform,
                registered: initially_registered,
                os_disabled: false,
                unsupported: false,
                error_detail: None,
                register_calls: 0,
                unregister_calls: 0,
                open_settings_calls: 0,
                kick_calls: 0,
            }),
        }
    }

    pub fn set_os_disabled(&self, disabled: bool) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.os_disabled = disabled;
        if disabled {
            guard.registered = false;
        }
    }

    pub fn set_unsupported(&self, unsupported: bool) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.unsupported = unsupported;
    }

    pub fn set_error(&self, error_detail: Option<String>) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.error_detail = error_detail;
    }

    pub fn register_calls(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .register_calls
    }

    pub fn unregister_calls(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .unregister_calls
    }

    pub fn open_settings_calls(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .open_settings_calls
    }

    pub fn kick_calls(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .kick_calls
    }
}

impl SendHelperRegistration for MockSendHelperRegistration {
    fn platform_name(&self) -> &'static str {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .platform
    }

    fn query_status(&self, enabled_in_config: bool) -> BackgroundSendHelperStatus {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.unsupported {
            return BackgroundSendHelperStatus::unsupported(
                guard.platform,
                enabled_in_config,
                Some("Unsupported in mock environment.".to_string()),
            );
        }
        if let Some(ref err) = guard.error_detail {
            return BackgroundSendHelperStatus::error(
                guard.platform,
                enabled_in_config,
                err.clone(),
            );
        }
        if !enabled_in_config {
            return BackgroundSendHelperStatus::disabled_by_user(guard.platform);
        }
        if guard.os_disabled {
            return BackgroundSendHelperStatus::disabled_in_os(
                guard.platform,
                true,
                Some("Disabled in system settings.".to_string()),
            );
        }
        if guard.registered {
            BackgroundSendHelperStatus::registered(guard.platform, true)
        } else {
            BackgroundSendHelperStatus {
                platform: guard.platform.to_string(),
                enabled: true,
                state: BackgroundSendHelperState::DisabledByUser,
                registered: false,
                os_disabled: false,
                detail: None,
            }
        }
    }

    fn register(&self) -> BackgroundSendHelperStatus {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.register_calls += 1;
        if guard.unsupported {
            return BackgroundSendHelperStatus::unsupported(
                guard.platform,
                true,
                Some("Unsupported in mock environment.".to_string()),
            );
        }
        if let Some(ref err) = guard.error_detail {
            return BackgroundSendHelperStatus::error(guard.platform, true, err.clone());
        }
        if guard.os_disabled {
            return BackgroundSendHelperStatus::disabled_in_os(
                guard.platform,
                true,
                Some("Disabled in system settings.".to_string()),
            );
        }
        guard.registered = true;
        BackgroundSendHelperStatus::registered(guard.platform, true)
    }

    fn unregister(&self) -> BackgroundSendHelperStatus {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.unregister_calls += 1;
        guard.registered = false;
        BackgroundSendHelperStatus::disabled_by_user(guard.platform)
    }

    fn open_system_settings(&self) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.open_settings_calls += 1;
        Ok(())
    }

    fn kick_background_helper(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.kick_calls += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_task_xml_contains_required_triggers_security_and_no_secrets() {
        let xml = build_windows_task_xml(
            r#"C:\Users\alice\AppData\Local\Hearth Mail\hearth-mail.exe"#,
            true,
        );
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<Interval>PT5M</Interval>"));
        assert!(xml.contains("<StopAtDurationEnd>false</StopAtDurationEnd>"));
        assert!(xml.contains("Microsoft-Windows-Power-Troubleshooter"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(xml.contains("<RunLevel>LeastPrivilege</RunLevel>"));
        assert!(xml.contains("<Hidden>true</Hidden>"));
        assert!(xml.contains("<WakeToRun>false</WakeToRun>"));
        assert!(xml.contains("<StartWhenAvailable>true</StartWhenAvailable>"));
        assert!(xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
        assert!(xml.contains("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>"));
        assert!(xml.contains("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT10M</ExecutionTimeLimit>"));
        assert!(xml.contains(
            r#"<Command>C:\Users\alice\AppData\Local\Hearth Mail\hearth-mail.exe</Command>"#
        ));
        assert!(xml.contains("<Arguments>--background-send</Arguments>"));
        assert!(!xml.contains("Password"));
        assert!(!xml.contains("hearth.db.encryption_key"));

        let logon_only = build_windows_task_xml(r#"C:\Apps\A&B\hearth-mail.exe"#, false);
        assert!(!logon_only.contains("<EventTrigger>"));
        assert!(logon_only.contains(r#"<Command>C:\Apps\A&amp;B\hearth-mail.exe</Command>"#));
    }

    #[test]
    fn windows_task_query_xml_parser_detects_enabled_disabled_and_malformed() {
        let enabled_xml =
            build_windows_task_xml(r#"C:\Program Files\Hearth\hearth-mail.exe"#, true);
        assert_eq!(
            parse_windows_task_query_xml(&enabled_xml),
            WindowsTaskQueryState::Enabled {
                command: Some(r#"C:\Program Files\Hearth\hearth-mail.exe"#.to_string()),
                arguments: Some("--background-send".to_string()),
            }
        );

        // Task disabled in Task Scheduler has `<Enabled>false</Enabled>` inside `<Settings>`
        // even though `<LogonTrigger>` still contains `<Enabled>true</Enabled>`.
        let disabled_xml = enabled_xml.replace(
            "    <AllowStartOnDemand>true</AllowStartOnDemand>\n    <Enabled>true</Enabled>",
            "    <AllowStartOnDemand>true</AllowStartOnDemand>\n    <Enabled>false</Enabled>",
        );
        assert_eq!(
            parse_windows_task_query_xml(&disabled_xml),
            WindowsTaskQueryState::Disabled {
                command: Some(r#"C:\Program Files\Hearth\hearth-mail.exe"#.to_string()),
                arguments: Some("--background-send".to_string()),
            }
        );

        assert_eq!(
            parse_windows_task_query_xml("not xml"),
            WindowsTaskQueryState::Malformed
        );
    }

    #[test]
    fn utf16_round_trip_decoding_handles_bom_and_utf8() {
        let sample = build_windows_task_xml(r#"C:\Hearth\hearth-mail.exe"#, false);
        let utf16 = encode_utf16_le_with_bom(&sample);
        assert_eq!(decode_windows_command_output(&utf16), sample);

        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice(sample.as_bytes());
        assert_eq!(decode_windows_command_output(&utf8_bom), sample);
    }

    #[test]
    fn macos_sm_status_mapping_covers_all_states() {
        let reg = map_macos_sm_status(1, true, None);
        assert_eq!(reg.state, BackgroundSendHelperState::Registered);
        assert!(reg.registered);
        assert!(!reg.os_disabled);

        let denied = map_macos_sm_status(2, true, None);
        assert_eq!(denied.state, BackgroundSendHelperState::DisabledInOs);
        assert!(denied.os_disabled);
        assert!(!denied.registered);

        let denied_when_off = map_macos_sm_status(2, false, None);
        assert_eq!(
            denied_when_off.state,
            BackgroundSendHelperState::DisabledByUser
        );

        let unsupported = map_macos_sm_status(-1, true, None);
        assert_eq!(unsupported.state, BackgroundSendHelperState::Unsupported);

        let not_found = map_macos_sm_status(3, true, None);
        assert_eq!(not_found.state, BackgroundSendHelperState::Unsupported);

        let err = map_macos_sm_status(-2, true, Some("boom".to_string()));
        assert_eq!(err.state, BackgroundSendHelperState::Error);
        assert_eq!(err.detail.as_deref(), Some("boom"));
    }

    #[test]
    fn bundled_macos_plist_is_valid_xml_with_expected_keys_and_no_secrets() {
        let plist_raw = include_str!("../macos/com.hearthmail.app.sendhelper.plist");
        let parsed: plist::Value =
            plist::from_bytes(plist_raw.as_bytes()).expect("valid LaunchAgent plist");
        let dict = parsed.as_dictionary().expect("plist root must be dict");
        assert_eq!(
            dict.get("Label").and_then(|v| v.as_string()),
            Some(MACOS_LAUNCH_AGENT_LABEL)
        );
        assert_eq!(
            dict.get("BundleProgram").and_then(|v| v.as_string()),
            Some("Contents/MacOS/hearth-mail")
        );
        let args: Vec<&str> = dict
            .get("ProgramArguments")
            .and_then(|v| v.as_array())
            .expect("ProgramArguments array")
            .iter()
            .filter_map(|v| v.as_string())
            .collect();
        assert_eq!(
            args,
            vec!["Contents/MacOS/hearth-mail", BACKGROUND_SEND_ARG]
        );
        assert_eq!(
            dict.get("RunAtLoad").and_then(|v| v.as_boolean()),
            Some(true)
        );
        assert_eq!(
            dict.get("StartInterval")
                .and_then(|v| v.as_signed_integer()),
            Some(60)
        );
        assert_eq!(
            dict.get("ProcessType").and_then(|v| v.as_string()),
            Some("Background")
        );
        assert!(!plist_raw.contains("encryption_key"));
        assert!(!plist_raw.contains("password"));
    }

    #[test]
    fn mock_registration_sync_respects_user_toggle_and_os_disabled() {
        let mock = MockSendHelperRegistration::new_for_platform("macos", false);
        let st = mock.sync_with_config(true);
        assert_eq!(st.state, BackgroundSendHelperState::Registered);
        assert_eq!(mock.register_calls(), 1);

        // User turns setting off -> unregisters immediately.
        let off = mock.sync_with_config(false);
        assert_eq!(off.state, BackgroundSendHelperState::DisabledByUser);
        assert!(!off.registered);
        assert_eq!(mock.unregister_calls(), 1);

        // User disables in OS settings while app setting is on -> sync preserves DisabledInOs.
        mock.set_os_disabled(true);
        let os_off = mock.sync_with_config(true);
        assert_eq!(os_off.state, BackgroundSendHelperState::DisabledInOs);
        assert!(os_off.os_disabled);
        assert_eq!(mock.register_calls(), 1);

        // Opening system settings increments call counter.
        mock.open_system_settings().unwrap();
        assert_eq!(mock.open_settings_calls(), 1);
    }
}
