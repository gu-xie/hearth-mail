//! Cross-platform OS lifecycle observers for sleep/wake and network reachability changes.
//!
//! - **macOS**: `NSWorkspaceDidWakeNotification` + `Network.framework` `nw_path_monitor_create()`
//!   (via `src-tauri/src/macos_wake.m`).
//! - **Windows**: `PowerRegisterSuspendResumeNotification` (`DEVICE_NOTIFY_CALLBACK` — works
//!   even when hidden in system tray without a visible HWND) + `NotifyIpInterfaceChange`
//!   (`iphlpapi.dll`), with clean `PowerUnregisterSuspendResumeNotification` /
//!   `CancelMibChangeNotify2` teardown on shutdown.
//! - **Other targets / tests**: no-op OS hooks (paired with wall-clock jump detection in
//!   `SyncScheduler` and `SendDispatcher`).

use std::sync::{Arc, Mutex, OnceLock};

pub type WakeListener = Arc<dyn Fn() + Send + Sync>;
pub type NetworkListener = Arc<dyn Fn(bool) + Send + Sync>;

static WAKE_LISTENERS: OnceLock<Mutex<Vec<WakeListener>>> = OnceLock::new();
static NETWORK_LISTENERS: OnceLock<Mutex<Vec<NetworkListener>>> = OnceLock::new();

fn wake_listeners() -> &'static Mutex<Vec<WakeListener>> {
    WAKE_LISTENERS.get_or_init(|| Mutex::new(Vec::new()))
}

fn network_listeners() -> &'static Mutex<Vec<NetworkListener>> {
    NETWORK_LISTENERS.get_or_init(|| Mutex::new(Vec::new()))
}

#[cfg_attr(not(any(target_os = "macos", target_os = "windows", test)), allow(dead_code))]
fn dispatch_wake() {
    let listeners: Vec<WakeListener> = wake_listeners()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    for cb in listeners {
        cb();
    }
}

#[cfg_attr(not(any(target_os = "macos", target_os = "windows", test)), allow(dead_code))]
fn dispatch_network_change(reachable: bool) {
    let listeners: Vec<NetworkListener> = network_listeners()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    for cb in listeners {
        cb(reachable);
    }
}

/// Registers a callback fired when the OS wakes from sleep/standby and ensures the native OS
/// wake observer is installed once.
pub fn register_wake_listener(cb: WakeListener) {
    if let Ok(mut guard) = wake_listeners().lock() {
        guard.push(cb);
    }
    install_native_wake_observer_once();
}

/// Registers a callback fired when OS network reachability or active interfaces change and
/// ensures the native OS network monitor is installed once.
pub fn register_network_listener(cb: NetworkListener) {
    if let Ok(mut guard) = network_listeners().lock() {
        guard.push(cb);
    }
    install_native_network_monitor_once();
}

/// Unregisters native OS observers cleanly on process exit (Windows).
pub fn cleanup_platform_observers() {
    #[cfg(target_os = "windows")]
    windows_impl::unregister_all();
}

/// Classifies a Win32 `WM_POWERBROADCAST` event code (`PBT_*`) into whether the system is
/// resuming from sleep/standby. Compiled cross-platform for deterministic unit testing.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn is_windows_resume_power_event(power_event_type: u32) -> bool {
    // PBT_APMRESUMESUSPEND (7), PBT_APMRESUMEAUTOMATIC (18), PBT_APMRESUMECRITICAL (6)
    matches!(power_event_type, 6 | 7 | 18)
}

/// Classifies a Win32 `MIB_NOTIFICATION_TYPE` from `NotifyIpInterfaceChange` into an optional
/// reachability notification (`Some(true)` for add/parameter update, `Some(false)` for delete,
/// `None` for initial snapshot). Compiled cross-platform for deterministic unit testing.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn classify_windows_mib_notification(notification_type: i32) -> Option<bool> {
    // MibParameterNotification (0), MibAddInstance (1), MibDeleteInstance (2), MibInitialNotification (3)
    match notification_type {
        0 | 1 => Some(true),
        2 => Some(false),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use std::sync::Once;

    extern "C" {
        fn hearth_install_wake_observer(cb: extern "C" fn());
        fn hearth_install_network_monitor(cb: extern "C" fn(bool));
    }

    static WAKE_INIT: Once = Once::new();
    static NETWORK_INIT: Once = Once::new();

    extern "C" fn on_system_wake() {
        super::dispatch_wake();
    }

    extern "C" fn on_network_change(reachable: bool) {
        super::dispatch_network_change(reachable);
    }

    pub fn install_wake_once() {
        WAKE_INIT.call_once(|| {
            // SAFETY: Registers an AppKit NSWorkspaceDidWakeNotification observer with a static
            // extern "C" callback that only invokes thread-safe Rust callbacks.
            unsafe {
                hearth_install_wake_observer(on_system_wake);
            }
        });
    }

    pub fn install_network_once() {
        NETWORK_INIT.call_once(|| {
            // SAFETY: Starts a Network.framework nw_path_monitor on a dedicated serial dispatch
            // queue with a static extern "C" callback that only invokes thread-safe Rust callbacks.
            unsafe {
                hearth_install_network_monitor(on_network_change);
            }
        });
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::{Mutex, Once, OnceLock};

    use windows_sys::Win32::Foundation::{ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, NotifyIpInterfaceChange, MIB_IPINTERFACE_ROW,
        MIB_NOTIFICATION_TYPE,
    };
    use windows_sys::Win32::Networking::WinSock::AF_UNSPEC;
    use windows_sys::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, PowerUnregisterSuspendResumeNotification,
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::DEVICE_NOTIFY_CALLBACK;

    struct WindowsRegistrations {
        power_handle: Option<HPOWERNOTIFY>,
        // Keep the subscribe parameters struct alive until PowerUnregisterSuspendResumeNotification.
        _power_params: Option<Box<DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS>>,
        ip_handle: Option<isize>,
    }

    // SAFETY: Raw handles are OS-wide opaque registration tokens accessed only under Mutex.
    unsafe impl Send for WindowsRegistrations {}

    static REGISTRATIONS: OnceLock<Mutex<WindowsRegistrations>> = OnceLock::new();
    static WAKE_INIT: Once = Once::new();
    static NETWORK_INIT: Once = Once::new();

    fn registrations() -> &'static Mutex<WindowsRegistrations> {
        REGISTRATIONS.get_or_init(|| {
            Mutex::new(WindowsRegistrations {
                power_handle: None,
                _power_params: None,
                ip_handle: None,
            })
        })
    }

    unsafe extern "system" fn on_power_broadcast(
        _context: *const c_void,
        r#type: u32,
        _setting: *const c_void,
    ) -> u32 {
        if super::is_windows_resume_power_event(r#type) {
            super::dispatch_wake();
        }
        ERROR_SUCCESS
    }

    unsafe extern "system" fn on_ip_interface_change(
        _caller_context: *const c_void,
        _row: *const MIB_IPINTERFACE_ROW,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if let Some(reachable) = super::classify_windows_mib_notification(notification_type) {
            super::dispatch_network_change(reachable);
        }
    }

    pub fn install_wake_once() {
        WAKE_INIT.call_once(|| {
            let mut params = Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
                Callback: Some(on_power_broadcast),
                Context: ptr::null_mut(),
            });
            let mut raw_handle: *mut c_void = ptr::null_mut();
            // SAFETY: `params` stays pinned in a heap Box owned by `REGISTRATIONS` until
            // `PowerUnregisterSuspendResumeNotification` is called on clean shutdown.
            let status = unsafe {
                PowerRegisterSuspendResumeNotification(
                    DEVICE_NOTIFY_CALLBACK,
                    (&mut *params as *mut DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS).cast::<c_void>()
                        as HANDLE,
                    &mut raw_handle,
                )
            };
            if status == ERROR_SUCCESS && !raw_handle.is_null() {
                if let Ok(mut guard) = registrations().lock() {
                    guard.power_handle = Some(raw_handle as HPOWERNOTIFY);
                    guard._power_params = Some(params);
                }
            } else {
                tracing::warn!(
                    status,
                    "PowerRegisterSuspendResumeNotification failed; falling back to wall-clock wake detection"
                );
            }
        });
    }

    pub fn install_network_once() {
        NETWORK_INIT.call_once(|| {
            let mut handle: HANDLE = ptr::null_mut();
            // SAFETY: Registers a static callback with iphlpapi.dll; `handle` is cancelled via
            // `CancelMibChangeNotify2` during `unregister_all`.
            let status = unsafe {
                NotifyIpInterfaceChange(
                    AF_UNSPEC,
                    Some(on_ip_interface_change),
                    ptr::null(),
                    false,
                    &mut handle,
                )
            };
            if status == ERROR_SUCCESS && !handle.is_null() {
                if let Ok(mut guard) = registrations().lock() {
                    guard.ip_handle = Some(handle as isize);
                }
            } else {
                tracing::warn!(
                    status,
                    "NotifyIpInterfaceChange failed; webview online triggers remain active"
                );
            }
        });
    }

    pub fn unregister_all() {
        let Ok(mut guard) = registrations().lock() else {
            return;
        };
        if let Some(power_handle) = guard.power_handle.take() {
            // SAFETY: `power_handle` was returned by `PowerRegisterSuspendResumeNotification`.
            unsafe {
                let _ = PowerUnregisterSuspendResumeNotification(power_handle);
            }
            guard._power_params = None;
        }
        if let Some(ip_handle) = guard.ip_handle.take() {
            // SAFETY: `ip_handle` was returned by `NotifyIpInterfaceChange`.
            unsafe {
                let _ = CancelMibChangeNotify2(ip_handle as HANDLE);
            }
        }
    }
}

fn install_native_wake_observer_once() {
    #[cfg(target_os = "macos")]
    macos_impl::install_wake_once();
    #[cfg(target_os = "windows")]
    windows_impl::install_wake_once();
}

fn install_native_network_monitor_once() {
    #[cfg(target_os = "macos")]
    macos_impl::install_network_once();
    #[cfg(target_os = "windows")]
    windows_impl::install_network_once();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_power_and_mib_classifiers_match_win32_constants() {
        // PBT_APMRESUMECRITICAL (6), PBT_APMRESUMESUSPEND (7), PBT_APMRESUMEAUTOMATIC (18)
        assert!(is_windows_resume_power_event(6));
        assert!(is_windows_resume_power_event(7));
        assert!(is_windows_resume_power_event(18));
        // PBT_APMSUSPEND (4), PBT_APMPOWERSTATUSCHANGE (10)
        assert!(!is_windows_resume_power_event(4));
        assert!(!is_windows_resume_power_event(10));

        // MibParameterNotification (0), MibAddInstance (1) -> reachable; Delete (2) -> false; Initial (3) -> None
        assert_eq!(classify_windows_mib_notification(0), Some(true));
        assert_eq!(classify_windows_mib_notification(1), Some(true));
        assert_eq!(classify_windows_mib_notification(2), Some(false));
        assert_eq!(classify_windows_mib_notification(3), None);
    }
}
