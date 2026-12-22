//! Native macOS window craft for Hearth Mail (HEA-55 / HEA-62).
//!
//! Keeps the main window and detached pop-out windows visually unified under
//! Smoked Glass & Graphite (Dark) and Frosted Glass & Mist Grey (Light):
//! - Overlay titlebar with hidden native title and traffic lights vertically
//!   centered in the unified 44px topbar rhythm (`x = 16`, `y = 22`).
//! - Transparent WKWebView (`drawsBackground = false`) backed by macOS
//!   `NSVisualEffectView` (`UnderWindowBackground`, `FollowsWindowActiveState`)
//!   so live desktop vibrancy shines beneath translucent glass panes and startup
//!   never flashes stark white.
//! - Live `NSWindow` / `NSApp` appearance synchronization whenever `config.layout.theme`
//!   loads at startup or changes via `save_config` (`system` -> follows macOS
//!   appearance automatically, `dark` -> DarkAqua, `light` -> Aqua).

use hearth_core::ThemeMode;
use tauri::window::Color;
use tauri::{AppHandle, Manager, Runtime, Theme, WebviewWindow, WebviewWindowBuilder};

#[cfg(target_os = "macos")]
use tauri::utils::config::WindowEffectsConfig;
#[cfg(target_os = "macos")]
use tauri::window::{Effect, EffectState, EffectsBuilder};

#[cfg(target_os = "macos")]
mod macos_drag {
    use std::ffi::c_void;

    extern "C" {
        fn hearth_macos_install_window_drag_monitor();
        fn hearth_macos_start_window_drag(ns_window_ptr: *mut c_void) -> bool;
    }

    pub fn install_monitor() {
        unsafe {
            hearth_macos_install_window_drag_monitor();
        }
    }

    pub fn start_window_drag(ns_window_ptr: *mut c_void) -> bool {
        if ns_window_ptr.is_null() {
            return false;
        }
        unsafe { hearth_macos_start_window_drag(ns_window_ptr) }
    }
}

/// Horizontal inset for macOS traffic light buttons (logical points).
pub const MACOS_TRAFFIC_LIGHT_X: f64 = 16.0;
/// Vertical offset centering macOS traffic light buttons inside the 44px topbar.
pub const MACOS_TRAFFIC_LIGHT_Y: f64 = 22.0;

/// Smoked Glass & Graphite (Dark) neutral graphite canvas fallback (`#0c0d0f`).
pub const DARK_CANVAS_BG: Color = Color(12, 13, 15, 255);
/// Frosted Glass & Mist Grey (Light) neutral mist canvas fallback (`#eceef1`).
pub const LIGHT_CANVAS_BG: Color = Color(236, 238, 241, 255);
/// Transparent WebView2 canvas used when Windows 11 Mica backdrop succeeds.
pub const TRANSPARENT_CANVAS_BG: Color = Color(0, 0, 0, 0);

/// Maps Hearth Mail's `ThemeMode` to Tauri's native window/app theme.
/// `ThemeMode::System` maps to `None` so macOS appearance changes propagate natively.
pub fn tauri_theme_for_mode(mode: ThemeMode) -> Option<Theme> {
    match mode {
        ThemeMode::System => None,
        ThemeMode::Dark => Some(Theme::Dark),
        ThemeMode::Light => Some(Theme::Light),
    }
}

/// Fallback opaque canvas color for platforms without behind-window vibrancy (e.g. Windows 10
/// or whenever Mica cannot be applied).
pub fn fallback_canvas_color(mode: ThemeMode, resolved_system: Option<Theme>) -> Color {
    match mode {
        ThemeMode::Dark => DARK_CANVAS_BG,
        ThemeMode::Light => LIGHT_CANVAS_BG,
        ThemeMode::System => match resolved_system {
            Some(Theme::Light) => LIGHT_CANVAS_BG,
            Some(Theme::Dark) | None => DARK_CANVAS_BG,
            _ => DARK_CANVAS_BG,
        },
    }
}

/// Maps Hearth Mail's `ThemeMode` (plus optional resolved system theme) to the `dark` flag
/// expected by `window_vibrancy::apply_mica` on Windows 11.
pub fn mica_dark_for_mode(mode: ThemeMode, resolved_system: Option<Theme>) -> Option<bool> {
    match mode {
        ThemeMode::Dark => Some(true),
        ThemeMode::Light => Some(false),
        ThemeMode::System => match resolved_system {
            Some(Theme::Dark) => Some(true),
            Some(Theme::Light) => Some(false),
            _ => None,
        },
    }
}

/// Picks the WebView2 background color on Windows: transparent when Windows 11 Mica is active
/// so desktop tinting shines through, or the opaque theme canvas (`#0c0d0f` / `#eceef1`) on
/// Windows 10 or whenever Mica fails.
pub fn windows_canvas_color(
    mode: ThemeMode,
    resolved_system: Option<Theme>,
    mica_applied: bool,
) -> Color {
    if mica_applied {
        TRANSPARENT_CANVAS_BG
    } else {
        fallback_canvas_color(mode, resolved_system)
    }
}

/// Canonical macOS behind-window vibrancy configuration shared by main and pop-out windows.
#[cfg(target_os = "macos")]
pub fn macos_window_effects() -> WindowEffectsConfig {
    EffectsBuilder::new()
        .effect(Effect::UnderWindowBackground)
        .state(EffectState::FollowsWindowActiveState)
        .build()
}

/// Applies the configured theme (and Windows 11 Mica with solid canvas fallback) to an existing window.
pub fn apply_window_theme<R: Runtime>(window: &WebviewWindow<R>, mode: ThemeMode) {
    let _ = window.set_theme(tauri_theme_for_mode(mode));

    #[cfg(target_os = "windows")]
    {
        let resolved = window.theme().ok();
        let mica_applied =
            window_vibrancy::apply_mica(window, mica_dark_for_mode(mode, resolved)).is_ok();
        let _ = window.set_background_color(Some(windows_canvas_color(
            mode,
            resolved,
            mica_applied,
        )));
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let resolved = window.theme().ok();
        let _ = window.set_background_color(Some(fallback_canvas_color(mode, resolved)));
    }
}

/// Whether the main window should use OS-drawn native window decorations.
///
/// - **Windows**: `false` — Hearth Mail renders custom Fluent caption buttons inside
///   the 44px topbar while Tauri/tao preserve native resize grips, Aero Snap,
///   maximize/minimize animations, and DWM shadows (`set_shadow(true)`).
/// - **macOS / other**: `true` — macOS uses `titleBarStyle: Overlay` with native
///   traffic lights and hidden title.
pub fn main_window_uses_decorations(is_windows: bool) -> bool {
    !is_windows
}

/// Whether the main window should explicitly enable Tauri's undecorated DWM shadow
/// (preserving the subtle 1px border, Win 11 rounded corners, and DWM resize insets).
pub fn main_window_uses_undecorated_shadow(is_windows: bool) -> bool {
    is_windows
}

/// Whether detached pop-out windows keep OS-drawn native window decorations.
///
/// Both macOS (Overlay titlebar) and Windows (native frame with dynamic window title)
/// keep decorations enabled on pop-out windows.
pub fn popout_window_uses_decorations(_is_windows: bool) -> bool {
    true
}

/// Configures the main window during app `setup()` before revealing it, preventing
/// any appearance mismatch or white flash on startup.
pub fn apply_main_window_startup_craft<R: Runtime>(window: &WebviewWindow<R>, mode: ThemeMode) {
    #[cfg(target_os = "windows")]
    {
        let _ = window.set_decorations(main_window_uses_decorations(true));
        let _ = window.set_shadow(main_window_uses_undecorated_shadow(true));
        crate::window_menu::apply_startup_menu_visibility(window);
    }

    apply_window_theme(window, mode);

    #[cfg(target_os = "macos")]
    {
        macos_drag::install_monitor();
        let _ = window.set_effects(macos_window_effects());
    }

    let _ = window.show();
    let _ = window.set_focus();
}

/// Starts a native OS window drag for the calling webview window.
///
/// On macOS, schedules `performWindowDragWithEvent:` on the next main-thread runloop turn
/// using the real hardware-backed `LeftMouseDown` `NSEvent` captured by our local event
/// monitor, avoiding `tao`'s `NSApp.currentEvent` race after WKWebView's async XPC/IPC
/// round-trip. On Windows and Linux, delegates directly to Tauri's `window.start_dragging()`.
#[tauri::command]
pub fn start_window_drag<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(ns_window) = target.ns_window() {
                    let _ = macos_drag::start_window_drag(ns_window);
                }
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.start_dragging().map_err(|e| e.to_string())
    }
}

/// Synchronizes native window/app appearance across all open windows when theme changes.
pub fn sync_app_theme<R: Runtime>(app: &AppHandle<R>, mode: ThemeMode) {
    for window in app.webview_windows().values() {
        apply_window_theme(window, mode);
    }
}

/// Applies platform-native window craft to a pop-out `WebviewWindowBuilder` so pop-outs match
/// the main window:
/// - macOS: overlay titlebar, traffic light inset, transparent WKWebView, `underWindowBackground`.
/// - Windows: native title bar (`decorations: true`), hidden until post-build Mica/fallback craft.
pub fn configure_popout_builder<'a, R: Runtime>(
    builder: WebviewWindowBuilder<'a, R, AppHandle<R>>,
    mode: ThemeMode,
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    let builder = builder
        .disable_drag_drop_handler()
        .theme(tauri_theme_for_mode(mode));

    #[cfg(target_os = "macos")]
    {
        builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(
                MACOS_TRAFFIC_LIGHT_X,
                MACOS_TRAFFIC_LIGHT_Y,
            ))
            .transparent(true)
            .effects(macos_window_effects())
    }

    #[cfg(target_os = "windows")]
    {
        builder
            .decorations(popout_window_uses_decorations(true))
            .transparent(true)
            .visible(false)
            .background_color(fallback_canvas_color(mode, None))
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        builder.background_color(fallback_canvas_color(mode, None))
    }
}

/// Completes platform-specific pop-out window setup immediately after `WebviewWindowBuilder::build`.
/// On Windows this applies Mica (with solid `#0c0d0f` / `#eceef1` fallback) before showing the window.
pub fn apply_popout_window_post_build_craft<R: Runtime>(
    window: &WebviewWindow<R>,
    mode: ThemeMode,
) {
    #[cfg(target_os = "windows")]
    {
        crate::window_menu::apply_startup_menu_visibility(window);
        apply_window_theme(window, mode);
        let _ = window.show();
        let _ = window.set_focus();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, mode);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_theme_modes_to_native_tauri_theme() {
        assert_eq!(tauri_theme_for_mode(ThemeMode::System), None);
        assert_eq!(tauri_theme_for_mode(ThemeMode::Dark), Some(Theme::Dark));
        assert_eq!(tauri_theme_for_mode(ThemeMode::Light), Some(Theme::Light));
    }

    #[test]
    fn selects_neutral_graphite_or_mist_fallback_colors() {
        assert_eq!(DARK_CANVAS_BG, Color(12, 13, 15, 255));
        assert_eq!(LIGHT_CANVAS_BG, Color(236, 238, 241, 255));
        assert_eq!(fallback_canvas_color(ThemeMode::Dark, None), DARK_CANVAS_BG);
        assert_eq!(
            fallback_canvas_color(ThemeMode::Light, None),
            LIGHT_CANVAS_BG
        );
        assert_eq!(
            fallback_canvas_color(ThemeMode::System, Some(Theme::Light)),
            LIGHT_CANVAS_BG
        );
        assert_eq!(
            fallback_canvas_color(ThemeMode::System, Some(Theme::Dark)),
            DARK_CANVAS_BG
        );
        assert_eq!(
            fallback_canvas_color(ThemeMode::System, None),
            DARK_CANVAS_BG
        );
    }

    #[test]
    fn tauri_conf_main_window_matches_macos_craft_constants() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let main = &conf["app"]["windows"][0];

        assert_eq!(main["decorations"], true);
        assert_eq!(main["titleBarStyle"], "Overlay");
        assert_eq!(main["hiddenTitle"], true);
        assert_eq!(main["transparent"], true);
        assert_eq!(main["visible"], false);
        assert_eq!(main["dragDropEnabled"], false);
        assert_eq!(
            main["trafficLightPosition"]["x"].as_f64(),
            Some(MACOS_TRAFFIC_LIGHT_X)
        );
        assert_eq!(
            main["trafficLightPosition"]["y"].as_f64(),
            Some(MACOS_TRAFFIC_LIGHT_Y)
        );
        assert_eq!(
            main["windowEffects"]["effects"],
            serde_json::json!(["underWindowBackground"])
        );
        assert_eq!(main["windowEffects"]["state"], "followsWindowActiveState");
    }

    #[test]
    fn windows_mica_theme_and_solid_fallback_selection() {
        assert_eq!(mica_dark_for_mode(ThemeMode::Dark, None), Some(true));
        assert_eq!(mica_dark_for_mode(ThemeMode::Light, None), Some(false));
        assert_eq!(
            mica_dark_for_mode(ThemeMode::System, Some(Theme::Dark)),
            Some(true)
        );
        assert_eq!(
            mica_dark_for_mode(ThemeMode::System, Some(Theme::Light)),
            Some(false)
        );
        assert_eq!(mica_dark_for_mode(ThemeMode::System, None), None);

        assert_eq!(
            windows_canvas_color(ThemeMode::Dark, None, true),
            TRANSPARENT_CANVAS_BG
        );
        assert_eq!(
            windows_canvas_color(ThemeMode::Light, None, true),
            TRANSPARENT_CANVAS_BG
        );
        assert_eq!(
            windows_canvas_color(ThemeMode::Dark, None, false),
            DARK_CANVAS_BG
        );
        assert_eq!(
            windows_canvas_color(ThemeMode::Light, None, false),
            LIGHT_CANVAS_BG
        );
        assert_eq!(
            windows_canvas_color(ThemeMode::System, Some(Theme::Light), false),
            LIGHT_CANVAS_BG
        );
    }

    #[test]
    fn tauri_windows_bundle_config_uses_nsis_current_user_and_bootstrapper() {
        let base: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert_eq!(base["bundle"]["windows"]["nsis"]["installMode"], "currentUser");
        assert_eq!(
            base["bundle"]["windows"]["webviewInstallMode"]["type"],
            "downloadBootstrapper"
        );
        assert!(base["bundle"]["windows"].get("signCommand").is_none());

        let win: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json"))
                .expect("valid tauri.windows.conf.json");
        assert_eq!(win["bundle"]["targets"], serde_json::json!(["nsis"]));
    }

    #[test]
    fn windows_main_window_is_borderless_with_shadow_while_macos_and_popouts_keep_decorations() {
        assert!(!main_window_uses_decorations(true));
        assert!(main_window_uses_undecorated_shadow(true));
        assert!(popout_window_uses_decorations(true));

        assert!(main_window_uses_decorations(false));
        assert!(!main_window_uses_undecorated_shadow(false));
        assert!(popout_window_uses_decorations(false));
    }

    #[test]
    fn main_and_popout_capabilities_declare_required_window_permissions() {
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("valid capabilities/default.json");
        let perms: Vec<&str> = default_cap["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for required in [
            "core:default",
            "core:window:allow-start-dragging",
            "core:window:allow-minimize",
            "core:window:allow-maximize",
            "core:window:allow-unmaximize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-is-maximized",
            "core:window:allow-close",
        ] {
            assert!(
                perms.contains(&required),
                "capabilities/default.json missing required permission: {required}"
            );
        }
        // Main window custom Close button must use `close()` (emitting `CloseRequested`
        // for tray hide-on-close / quit guard) and must never bypass it via `destroy()`.
        assert!(
            !perms.contains(&"core:window:allow-destroy"),
            "capabilities/default.json must not grant core:window:allow-destroy"
        );

        let popout_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/popout.json"))
                .expect("valid capabilities/popout.json");
        assert_eq!(
            popout_cap["windows"],
            serde_json::json!(["thread-*", "compose-*", "reply-*"])
        );
    }

    #[test]
    fn custom_close_routes_through_windows_tray_and_quit_guard_policy() {
        use crate::lifecycle::{
            close_action_for_platform_with_tray, quit_guard_for_sends, CloseAction, QuitDecision,
        };

        // Windows with tray enabled: custom Close -> CloseRequested -> HideMainWindow
        assert_eq!(
            close_action_for_platform_with_tray("main", false, true),
            CloseAction::HideMainWindow
        );
        // Windows with tray disabled: custom Close -> CloseRequested -> QuitApp (guarded)
        assert_eq!(
            close_action_for_platform_with_tray("main", false, false),
            CloseAction::QuitApp
        );
        assert!(quit_guard_for_sends(1, 0, false).should_prevent_quit());
        assert_eq!(
            quit_guard_for_sends(0, 2, false),
            QuitDecision::PromptQueuedSends { queued_count: 2 }
        );
        assert_eq!(quit_guard_for_sends(0, 0, false), QuitDecision::AllowQuit);

        // macOS unchanged regardless of tray preference
        assert_eq!(
            close_action_for_platform_with_tray("main", true, false),
            CloseAction::HideMainWindow
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_effects_use_under_window_background_following_active_state() {
        let cfg = macos_window_effects();
        assert_eq!(cfg.effects, vec![Effect::UnderWindowBackground]);
        assert_eq!(cfg.state, Some(EffectState::FollowsWindowActiveState));
    }
}
