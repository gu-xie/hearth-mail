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

/// Horizontal inset for macOS traffic light buttons (logical points).
pub const MACOS_TRAFFIC_LIGHT_X: f64 = 16.0;
/// Vertical offset centering macOS traffic light buttons inside the 44px topbar.
pub const MACOS_TRAFFIC_LIGHT_Y: f64 = 22.0;

/// Smoked Glass & Graphite (Dark) neutral graphite canvas fallback (`#0c0d0f`).
pub const DARK_CANVAS_BG: Color = Color(12, 13, 15, 255);
/// Frosted Glass & Mist Grey (Light) neutral mist canvas fallback (`#eceef1`).
pub const LIGHT_CANVAS_BG: Color = Color(236, 238, 241, 255);

/// Maps Hearth Mail's `ThemeMode` to Tauri's native window/app theme.
/// `ThemeMode::System` maps to `None` so macOS appearance changes propagate natively.
pub fn tauri_theme_for_mode(mode: ThemeMode) -> Option<Theme> {
    match mode {
        ThemeMode::System => None,
        ThemeMode::Dark => Some(Theme::Dark),
        ThemeMode::Light => Some(Theme::Light),
    }
}

/// Fallback opaque canvas color for platforms without macOS behind-window vibrancy.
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

/// Canonical macOS behind-window vibrancy configuration shared by main and pop-out windows.
#[cfg(target_os = "macos")]
pub fn macos_window_effects() -> WindowEffectsConfig {
    EffectsBuilder::new()
        .effect(Effect::UnderWindowBackground)
        .state(EffectState::FollowsWindowActiveState)
        .build()
}

/// Applies the configured theme to an existing window.
pub fn apply_window_theme<R: Runtime>(window: &WebviewWindow<R>, mode: ThemeMode) {
    let _ = window.set_theme(tauri_theme_for_mode(mode));

    #[cfg(not(target_os = "macos"))]
    {
        let resolved = window.theme().ok();
        let _ = window.set_background_color(Some(fallback_canvas_color(mode, resolved)));
    }
}

/// Configures the main window during app `setup()` before revealing it, preventing
/// any appearance mismatch or white flash on startup.
pub fn apply_main_window_startup_craft<R: Runtime>(window: &WebviewWindow<R>, mode: ThemeMode) {
    apply_window_theme(window, mode);

    #[cfg(target_os = "macos")]
    let _ = window.set_effects(macos_window_effects());

    let _ = window.show();
    let _ = window.set_focus();
}

/// Synchronizes native window/app appearance across all open windows when theme changes.
pub fn sync_app_theme<R: Runtime>(app: &AppHandle<R>, mode: ThemeMode) {
    for window in app.webview_windows().values() {
        apply_window_theme(window, mode);
    }
}

/// Applies Hearth Mail's native macOS overlay titlebar, traffic lights, vibrancy,
/// and theme to a pop-out `WebviewWindowBuilder` so pop-outs match the main window.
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

    #[cfg(not(target_os = "macos"))]
    {
        builder.background_color(fallback_canvas_color(mode, None))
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

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_effects_use_under_window_background_following_active_state() {
        let cfg = macos_window_effects();
        assert_eq!(cfg.effects, vec![Effect::UnderWindowBackground]);
        assert_eq!(cfg.state, Some(EffectState::FollowsWindowActiveState));
    }
}
