//! Windows native menu bar visibility controller (issue #177).
//!
//! Kept strictly separate from menu item definitions (`build_app_menu` in `lib.rs`)
//! so future menu content changes (e.g. adding File/Help menus in #176) do not mix
//! with platform menu-bar visibility and Alt-toggle lifecycle logic.
//!
//! Platform behavior:
//! - **Windows**: Native menu bar starts hidden (`hide_menu()`) on both the borderless
//!   main window and native-frame pop-out windows. Bare `Alt` release invokes
//!   `toggle_window_menu`, while `Escape` / in-webview clicks invoke
//!   `set_window_menu_visible(false)`. Menu activation (`on_menu_event`) and top-level
//!   window focus loss (`WindowEvent::Focused(false)`) auto-hide the menu bar without
//!   ever calling blocking main-thread queries.
//! - **macOS / non-Windows**: All commands and lifecycle hooks are complete no-ops so
//!   the macOS system menu bar is never touched.

use std::collections::HashSet;
use std::sync::Mutex;

#[cfg(target_os = "windows")]
use tauri::Manager;
use tauri::{AppHandle, Runtime, State, WebviewWindow, Window};

/// Tracks which window labels currently have their Windows native menu bar shown.
///
/// Using an explicit state table avoids calling `window.is_menu_visible()` from the
/// main thread (which blocks on `run_on_main_thread` + channel `recv` in Tauri 2 and
/// would deadlock inside `on_window_event`, `on_menu_event`, or sync commands).
#[derive(Default)]
pub struct WindowMenuState {
    visible_windows: Mutex<HashSet<String>>,
}

impl WindowMenuState {
    /// Returns whether `label` is currently tracked as having a visible menu bar.
    pub fn is_visible(&self, label: &str) -> bool {
        self.visible_windows
            .lock()
            .map(|guard| guard.contains(label))
            .unwrap_or(false)
    }

    /// Updates tracked menu visibility for `label`.
    pub fn set_visible(&self, label: &str, visible: bool) {
        if let Ok(mut guard) = self.visible_windows.lock() {
            if visible {
                guard.insert(label.to_string());
            } else {
                guard.remove(label);
            }
        }
    }

    /// Marks `label` hidden and returns `true` iff it was previously tracked as visible.
    pub fn hide_if_visible(&self, label: &str) -> bool {
        self.visible_windows
            .lock()
            .map(|mut guard| guard.remove(label))
            .unwrap_or(false)
    }

    /// Removes `label` when a window is destroyed so closed pop-outs do not leak entries.
    pub fn remove_window(&self, label: &str) {
        if let Ok(mut guard) = self.visible_windows.lock() {
            guard.remove(label);
        }
    }

    /// Drains and returns all window labels currently tracked as having a visible menu bar.
    pub fn take_all_visible(&self) -> Vec<String> {
        self.visible_windows
            .lock()
            .map(|mut guard| guard.drain().collect())
            .unwrap_or_default()
    }
}

/// Returns whether windows should hide their native menu bar by default at startup.
///
/// - Windows: `true` (Alt-triggered menu bar keeps top chrome compact).
/// - macOS / other: `false` (macOS uses the global system menu bar).
pub fn menu_bar_hidden_by_default(is_windows: bool) -> bool {
    is_windows
}

/// Computes the target menu bar visibility for an explicit show/hide request.
///
/// Returns `None` on non-Windows platforms (no-op).
pub fn next_menu_visibility_for_set(is_windows: bool, requested: bool) -> Option<bool> {
    if is_windows {
        Some(requested)
    } else {
        None
    }
}

/// Computes the target menu bar visibility for a toggle request (e.g. bare `Alt` release).
///
/// Returns `None` on non-Windows platforms (no-op).
pub fn next_menu_visibility_for_toggle(is_windows: bool, currently_visible: bool) -> Option<bool> {
    if is_windows {
        Some(!currently_visible)
    } else {
        None
    }
}

/// Returns whether a focus transition should auto-hide a shown Windows native menu bar.
pub fn should_auto_hide_menu_on_focus_change(is_windows: bool, focused: bool) -> bool {
    is_windows && !focused
}

/// Returns whether executing a native menu action should auto-hide the Windows menu bar.
pub fn should_auto_hide_menu_after_menu_event(is_windows: bool) -> bool {
    is_windows
}

/// Applies the platform default startup menu visibility to a newly configured window.
pub fn apply_startup_menu_visibility<R: Runtime>(window: &WebviewWindow<R>) {
    #[cfg(target_os = "windows")]
    {
        if menu_bar_hidden_by_default(true) {
            let _ = window.hide_menu();
            if let Some(state) = window.try_state::<WindowMenuState>() {
                state.set_visible(window.label(), false);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
    }
}

/// Auto-hides the Windows native menu bar when the top-level window loses focus.
pub fn handle_window_focus_change<R: Runtime>(window: &Window<R>, focused: bool) {
    #[cfg(target_os = "windows")]
    {
        if should_auto_hide_menu_on_focus_change(true, focused) {
            let should_hide = window
                .try_state::<WindowMenuState>()
                .is_some_and(|state| state.hide_if_visible(window.label()));
            if should_hide {
                let _ = window.hide_menu();
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, focused);
    }
}

/// Cleans up tracked menu visibility state when a window is destroyed.
pub fn handle_window_destroyed<R: Runtime>(window: &Window<R>) {
    #[cfg(target_os = "windows")]
    {
        if let Some(state) = window.try_state::<WindowMenuState>() {
            state.remove_window(window.label());
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
    }
}

/// Auto-hides any shown Windows native menu bar after a menu item is activated.
pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "windows")]
    {
        if should_auto_hide_menu_after_menu_event(true) {
            let labels = app
                .try_state::<WindowMenuState>()
                .map(|state| state.take_all_visible())
                .unwrap_or_default();
            for label in labels {
                if let Some(window) = app.get_webview_window(&label) {
                    let _ = window.hide_menu();
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

/// Shows or hides the calling window's native menu bar on Windows.
///
/// Returns the resulting visibility (`false` on macOS / non-Windows where this is a no-op).
#[tauri::command]
pub fn set_window_menu_visible(
    window: WebviewWindow,
    state: State<'_, WindowMenuState>,
    visible: bool,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let next = next_menu_visibility_for_set(true, visible).unwrap_or(false);
        if next {
            window.show_menu().map_err(|e| e.to_string())?;
        } else {
            window.hide_menu().map_err(|e| e.to_string())?;
        }
        state.set_visible(window.label(), next);
        Ok(next)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state, visible);
        Ok(next_menu_visibility_for_set(false, false).unwrap_or(false))
    }
}

/// Toggles the calling window's native menu bar visibility on Windows (for bare `Alt`).
///
/// Returns the resulting visibility (`false` on macOS / non-Windows where this is a no-op).
#[tauri::command]
pub fn toggle_window_menu(
    window: WebviewWindow,
    state: State<'_, WindowMenuState>,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let currently_visible = state.is_visible(window.label());
        let next = next_menu_visibility_for_toggle(true, currently_visible).unwrap_or(false);
        if next {
            window.show_menu().map_err(|e| e.to_string())?;
        } else {
            window.hide_menu().map_err(|e| e.to_string())?;
        }
        state.set_visible(window.label(), next);
        Ok(next)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state);
        Ok(next_menu_visibility_for_toggle(false, false).unwrap_or(false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_hides_menu_by_default_and_toggles_cleanly() {
        assert!(menu_bar_hidden_by_default(true));
        assert_eq!(next_menu_visibility_for_set(true, true), Some(true));
        assert_eq!(next_menu_visibility_for_set(true, false), Some(false));
        assert_eq!(next_menu_visibility_for_toggle(true, false), Some(true));
        assert_eq!(next_menu_visibility_for_toggle(true, true), Some(false));
        assert!(should_auto_hide_menu_on_focus_change(true, false));
        assert!(!should_auto_hide_menu_on_focus_change(true, true));
        assert!(should_auto_hide_menu_after_menu_event(true));
    }

    #[test]
    fn macos_and_non_windows_menu_visibility_policies_are_noop() {
        assert!(!menu_bar_hidden_by_default(false));
        assert_eq!(next_menu_visibility_for_set(false, true), None);
        assert_eq!(next_menu_visibility_for_set(false, false), None);
        assert_eq!(next_menu_visibility_for_toggle(false, false), None);
        assert_eq!(next_menu_visibility_for_toggle(false, true), None);
        assert!(!should_auto_hide_menu_on_focus_change(false, false));
        assert!(!should_auto_hide_menu_on_focus_change(false, true));
        assert!(!should_auto_hide_menu_after_menu_event(false));
    }

    #[test]
    fn window_menu_state_tracks_toggle_focus_loss_menu_event_and_cleanup() {
        let state = WindowMenuState::default();

        // Starts hidden for all windows.
        assert!(!state.is_visible("main"));
        assert!(!state.hide_if_visible("main"));

        // Bare Alt toggles on, then off.
        let shown = next_menu_visibility_for_toggle(true, state.is_visible("main")).unwrap();
        assert!(shown);
        state.set_visible("main", shown);
        assert!(state.is_visible("main"));

        let hidden = next_menu_visibility_for_toggle(true, state.is_visible("main")).unwrap();
        assert!(!hidden);
        state.set_visible("main", hidden);
        assert!(!state.is_visible("main"));

        // Focus loss auto-hides only when visible.
        state.set_visible("main", true);
        assert!(state.hide_if_visible("main"));
        assert!(!state.is_visible("main"));
        assert!(!state.hide_if_visible("main"));

        // Menu event drains all windows with visible menus.
        state.set_visible("main", true);
        state.set_visible("thread-1", true);
        let mut drained = state.take_all_visible();
        drained.sort();
        assert_eq!(drained, vec!["main".to_string(), "thread-1".to_string()]);
        assert!(!state.is_visible("main"));
        assert!(!state.is_visible("thread-1"));

        // Window destruction cleans up pop-out entries.
        state.set_visible("compose-1", true);
        state.remove_window("compose-1");
        assert!(!state.is_visible("compose-1"));
    }
}
