//! Windows system-tray icon & menu routing (GitHub #174).
//!
//! Pure menu-ID and click-action routing helpers compile and are unit-tested on all
//! platforms. The native tray icon itself (`setup_windows_tray`) is compiled and
//! installed only on Windows (`#[cfg(target_os = "windows")]`), leaving macOS
//! menu-bar and Dock behavior strictly unchanged.

use tauri::Manager;

use crate::sync_scheduler::{SyncScheduler, SyncTrigger};

pub const TRAY_ICON_ID: &str = "hearth-tray";
pub const TRAY_TOOLTIP: &str = "Hearth Mail";

pub const TRAY_MENU_ID_OPEN: &str = "tray_open";
pub const TRAY_MENU_ID_SYNC: &str = "tray_sync";
pub const TRAY_MENU_ID_QUIT: &str = "tray_quit";

pub const TRAY_MENU_LABEL_OPEN: &str = "Open Hearth";
pub const TRAY_MENU_LABEL_SYNC: &str = "Sync now";
pub const TRAY_MENU_LABEL_QUIT: &str = "Quit";

/// High-level action corresponding to a Windows system-tray context menu item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayMenuAction {
    OpenHearth,
    SyncNow,
    Quit,
}

/// Static specification of the Windows tray context menu items in display order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayMenuEntry {
    Item {
        id: &'static str,
        label: &'static str,
    },
    Separator,
}

pub const TRAY_MENU_ENTRIES: &[TrayMenuEntry] = &[
    TrayMenuEntry::Item {
        id: TRAY_MENU_ID_OPEN,
        label: TRAY_MENU_LABEL_OPEN,
    },
    TrayMenuEntry::Item {
        id: TRAY_MENU_ID_SYNC,
        label: TRAY_MENU_LABEL_SYNC,
    },
    TrayMenuEntry::Separator,
    TrayMenuEntry::Item {
        id: TRAY_MENU_ID_QUIT,
        label: TRAY_MENU_LABEL_QUIT,
    },
];

/// Platform-independent representation of a tray icon mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayClickButton {
    Left,
    Right,
    Middle,
}

/// Platform-independent representation of a tray icon mouse button state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayClickState {
    Up,
    Down,
}

/// Routes a menu item ID to its corresponding [`TrayMenuAction`].
///
/// Returns `None` for application menu IDs or unknown IDs so the tray menu
/// listener never intercepts standard window/app menu events.
pub fn resolve_tray_menu_action(menu_id: &str) -> Option<TrayMenuAction> {
    match menu_id {
        TRAY_MENU_ID_OPEN => Some(TrayMenuAction::OpenHearth),
        TRAY_MENU_ID_SYNC => Some(TrayMenuAction::SyncNow),
        TRAY_MENU_ID_QUIT => Some(TrayMenuAction::Quit),
        _ => None,
    }
}

/// Returns `true` when clicking the tray icon should restore and focus the main window
/// (left-button release).
pub fn should_restore_on_tray_click(button: TrayClickButton, state: TrayClickState) -> bool {
    button == TrayClickButton::Left && state == TrayClickState::Up
}

/// Restores, unminimizes, shows, and focuses the `"main"` window.
pub fn restore_main_window(app: &tauri::AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// Triggers an immediate sync across all active accounts via [`SyncScheduler`].
pub fn trigger_tray_sync(app: &tauri::AppHandle) {
    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
        scheduler.try_send(SyncTrigger::All);
    }
}

/// Dispatches a resolved [`TrayMenuAction`].
pub fn handle_tray_menu_action(app: &tauri::AppHandle, action: TrayMenuAction) {
    match action {
        TrayMenuAction::OpenHearth => restore_main_window(app),
        TrayMenuAction::SyncNow => trigger_tray_sync(app),
        TrayMenuAction::Quit => crate::request_quit_with_guard(app),
    }
}

/// Creates and registers the Windows system-tray icon and its context menu.
#[cfg(target_os = "windows")]
pub fn setup_windows_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let open_item = MenuItemBuilder::with_id(TRAY_MENU_ID_OPEN, TRAY_MENU_LABEL_OPEN).build(app)?;
    let sync_item = MenuItemBuilder::with_id(TRAY_MENU_ID_SYNC, TRAY_MENU_LABEL_SYNC).build(app)?;
    let quit_item = MenuItemBuilder::with_id(TRAY_MENU_ID_QUIT, TRAY_MENU_LABEL_QUIT).build(app)?;

    let tray_menu = MenuBuilder::new(app)
        .item(&open_item)
        .item(&sync_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::<tauri::Wry>::with_id(TRAY_ICON_ID)
        .menu(&tray_menu)
        .tooltip(TRAY_TOOLTIP)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| {
            if let Some(action) = resolve_tray_menu_action(event.id().as_ref()) {
                handle_tray_menu_action(app_handle, action);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                ..
            } = event
            {
                let mapped_button = match button {
                    MouseButton::Left => TrayClickButton::Left,
                    MouseButton::Right => TrayClickButton::Right,
                    MouseButton::Middle => TrayClickButton::Middle,
                };
                let mapped_state = match button_state {
                    MouseButtonState::Up => TrayClickState::Up,
                    MouseButtonState::Down => TrayClickState::Down,
                };
                if should_restore_on_tray_click(mapped_button, mapped_state) {
                    restore_main_window(tray.app_handle());
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_menu_ids_route_to_expected_actions_and_ignore_app_menu_ids() {
        assert_eq!(
            resolve_tray_menu_action(TRAY_MENU_ID_OPEN),
            Some(TrayMenuAction::OpenHearth)
        );
        assert_eq!(
            resolve_tray_menu_action(TRAY_MENU_ID_SYNC),
            Some(TrayMenuAction::SyncNow)
        );
        assert_eq!(
            resolve_tray_menu_action(TRAY_MENU_ID_QUIT),
            Some(TrayMenuAction::Quit)
        );

        // App menu items and unknown IDs must return None so handlers never collide.
        for non_tray in [
            "app_settings",
            "app_check_updates",
            "view_zoom_in",
            "view_zoom_out",
            "view_zoom_reset",
            "view_sidebar",
            "view_list",
            "",
            "tray_unknown",
        ] {
            assert_eq!(resolve_tray_menu_action(non_tray), None);
        }
    }

    #[test]
    fn tray_menu_entries_have_expected_labels_order_and_separator() {
        assert_eq!(TRAY_TOOLTIP, "Hearth Mail");
        assert_eq!(
            TRAY_MENU_ENTRIES,
            &[
                TrayMenuEntry::Item {
                    id: "tray_open",
                    label: "Open Hearth",
                },
                TrayMenuEntry::Item {
                    id: "tray_sync",
                    label: "Sync now",
                },
                TrayMenuEntry::Separator,
                TrayMenuEntry::Item {
                    id: "tray_quit",
                    label: "Quit",
                },
            ]
        );
    }

    #[test]
    fn only_left_click_release_restores_main_window() {
        assert!(should_restore_on_tray_click(
            TrayClickButton::Left,
            TrayClickState::Up
        ));
        assert!(!should_restore_on_tray_click(
            TrayClickButton::Left,
            TrayClickState::Down
        ));
        assert!(!should_restore_on_tray_click(
            TrayClickButton::Right,
            TrayClickState::Up
        ));
        assert!(!should_restore_on_tray_click(
            TrayClickButton::Right,
            TrayClickState::Down
        ));
        assert!(!should_restore_on_tray_click(
            TrayClickButton::Middle,
            TrayClickState::Up
        ));
        assert!(!should_restore_on_tray_click(
            TrayClickButton::Middle,
            TrayClickState::Down
        ));
    }
}
