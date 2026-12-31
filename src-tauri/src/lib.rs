pub mod ai_discovery;
pub mod ai_models;
pub mod attachment_validation;
pub mod attachments;
pub mod background_send;
pub mod caldav;
pub mod classifier_lab;
pub mod commands;
pub mod connections_health;
pub mod contact_sources;
#[cfg(any(target_os = "windows", test))]
pub mod data_migration;
pub mod default_mail;
pub mod draft_attachments;
pub mod draft_sync;
pub mod events;
pub mod fake_provider;
pub mod google_calendar;
pub mod image_processing;
pub mod lifecycle;
pub mod macos_install;
pub mod mailto;
pub mod notifications;
pub mod onboarding;
pub mod platform_events;
pub mod popout;
pub mod profile_portability;
pub mod repair;
pub mod send_dispatcher;
pub mod send_helper;
pub mod send_lock;
pub mod smoke;
pub mod state;
pub mod storage;
pub mod sync_retry;
pub mod sync_scheduler;
pub mod thread_summary;
pub mod tray;
pub mod unsubscribe;
pub mod updater;
pub mod window_craft;
pub mod window_menu;

use std::sync::Arc;

use state::AppState;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager, WindowEvent};

pub const ALL_COMMAND_NAMES: &[&str] = &[
    "open_popout",
    "open_main_settings",
    "list_accounts",
    "list_account_tab_sources",
    "list_spaces",
    "create_space",
    "update_space",
    "delete_space",
    "assign_account_space",
    "get_active_space",
    "set_active_space",
    "plan_sweep",
    "commit_sweep_run",
    "undo_sweep_run",
    "list_sweep_runs",
    "list_calendars",
    "create_calendar",
    "update_calendar",
    "delete_calendar",
    "list_calendar_events",
    "create_calendar_event",
    "update_calendar_event",
    "delete_calendar_event",
    "get_private_event_note",
    "set_private_event_note",
    "import_ics_events",
    "export_calendar_ics",
    "test_caldav_connection",
    "connect_caldav_account",
    "list_caldav_accounts",
    "remove_caldav_account",
    "sync_caldav_calendars",
    "list_google_calendar_accounts",
    "connect_google_calendar",
    "disconnect_google_calendar",
    "sync_google_calendars",
    "start_oauth_login",
    "remove_account",
    "test_imap_connection",
    "connect_imap_account",
    "reconnect_imap_account",
    "switch_account_to_app_password",
    "list_imap_account_configs",
    "trigger_sync",
    "get_sync_status",
    "notify_sync_trigger",
    "check_account_connection",
    "list_categories",
    "list_threads",
    "get_thread",
    "open_attachment_in_provider",
    "list_message_attachments",
    "resolve_message_inline_images",
    "save_message_attachment",
    "preview_message_attachment",
    "cancel_attachment_download",
    "pick_draft_attachments",
    "add_draft_attachment_from_path",
    "add_draft_attachment_from_bytes",
    "cancel_draft_attachment",
    "import_message_attachment_to_draft",
    "import_message_inline_image_to_draft",
    "list_draft_attachments",
    "get_draft_attachment_data_url",
    "get_draft_attachment_data_urls_batch",
    "preview_draft_attachment",
    "update_draft_attachment",
    "remove_draft_attachment",
    "release_draft_attachments",
    "reconcile_draft_attachments",
    "sweep_orphan_draft_attachments",
    "clone_draft_attachments",
    "migrate_draft_attachments_account",
    "get_draft_sync_state",
    "complete_draft_sync_disclosure",
    "set_account_draft_sync",
    "dismiss_account_draft_sync_notice",
    "push_gmail_draft",
    "pull_gmail_drafts",
    "delete_gmail_draft",
    "enqueue_op",
    "undo_op",
    "list_unresolved_ops",
    "retry_failed_ops",
    "revert_move_category_sender_rule",
    "send_message",
    "check_send_intent",
    "list_pending_send_intents",
    "queue_send",
    "list_outbox",
    "list_scheduled_sends",
    "reschedule_queued_send",
    "cancel_scheduled_send",
    "restore_canceled_scheduled_send",
    "get_background_send_helper_status",
    "set_background_send_helper_enabled",
    "open_background_helper_os_settings",
    "take_pending_scheduled_notification",
    "undo_queued_send",
    "edit_queued_send",
    "send_queued_now",
    "retry_queued_send",
    "send_all_queued_now",
    "confirm_quit_with_queued",
    "classify_thread",
    "classify_backlog",
    "check_classifier_health",
    "test_classify_sample",
    "list_sender_rules",
    "upsert_sender_rule",
    "delete_sender_rule",
    "list_sender_bundle_prefs",
    "set_sender_bundle_enabled",
    "list_smart_rules",
    "create_smart_rule",
    "update_smart_rule",
    "delete_smart_rule",
    "rerank_search",
    "generate_draft",
    "cancel_draft_request",
    "summarize_thread",
    "get_config",
    "save_config",
    "export_settings_profile",
    "import_settings_profile",
    "get_privacy_badge",
    "list_network_log",
    "set_provider_secret",
    "has_provider_secret",
    "delete_provider_secret",
    "set_zoom",
    "check_for_update",
    "get_update_status",
    "get_release_notes",
    "get_whats_new_state",
    "set_whats_new_last_seen_version",
    "install_update",
    "get_install_location_status",
    "move_to_applications",
    "dismiss_move_to_applications",
    "relaunch_app",
    "get_gmail_oauth_client_status",
    "open_external_url",
    "open_email_link",
    "unsubscribe_thread",
    "discover_ai_servers",
    "fetch_ai_provider_models",
    "get_connections_health",
    "search_contacts",
    "forget_contact",
    "restore_contact",
    "list_forgotten_contacts",
    "get_contact_index_status",
    "set_contact_self_aliases",
    "get_contact_sources_status",
    "set_macos_contacts_enabled",
    "refresh_macos_contacts",
    "set_google_people_contacts_enabled",
    "grant_google_people_contacts_access",
    "refresh_google_people_contacts",
    "dismiss_google_contacts_reconnect_banner",
    "take_pending_mailto_links",
    "get_default_mail_app_status",
    "set_default_mail_app",
    "get_storage_status",
    "reset_encrypted_mail_cache",
    "retry_unlock_storage",
    "set_window_menu_visible",
    "start_window_drag",
    "toggle_window_menu",
];

fn is_smoke_test_requested() -> bool {
    let flag = std::env::args().any(|arg| arg == "--smoke-test");
    let env = std::env::var("HEARTH_SMOKE_TEST")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    flag || env
}

const MENU_ID_SETTINGS: &str = "app_settings";
const MENU_ID_CHECK_UPDATES: &str = "app_check_updates";
const MENU_ID_ABOUT: &str = "help_about";
const MENU_ID_RELEASE_NOTES: &str = "help_release_notes";
const MENU_ID_EXIT: &str = "file_exit";
const MENU_LABEL_SETTINGS: &str = "Settings\u{2026}";
const MENU_LABEL_CHECK_UPDATES: &str = "Check for Updates\u{2026}";
#[cfg_attr(target_os = "macos", allow(dead_code))]
const MENU_LABEL_ABOUT: &str = "About Hearth Mail";
#[cfg_attr(target_os = "macos", allow(dead_code))]
const MENU_LABEL_RELEASE_NOTES: &str = "Release Notes";
#[cfg_attr(target_os = "macos", allow(dead_code))]
const MENU_LABEL_EXIT: &str = "Exit";
const EVENT_MENU: &str = "hearth://menu";
const MENU_ACTION_SETTINGS: &str = "settings";
const MENU_ACTION_CHECK_UPDATES: &str = "check_updates";
const MENU_ACTION_ABOUT: &str = "about";
const MENU_ACTION_RELEASE_NOTES: &str = "release_notes";
const SETTINGS_SHORTCUT_DEDUPE_WINDOW: std::time::Duration =
    std::time::Duration::from_millis(500);

#[derive(Default)]
pub struct SettingsMenuDedupe {
    inner: std::sync::Mutex<SettingsMenuDedupeTimes>,
}

#[derive(Default)]
struct SettingsMenuDedupeTimes {
    last_menu_at: Option<std::time::Instant>,
    last_popout_at: Option<std::time::Instant>,
}

impl SettingsMenuDedupe {
    fn should_emit_from_menu(&self, now: std::time::Instant) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return true;
        };
        if let Some(last_popout) = guard.last_popout_at {
            if now.saturating_duration_since(last_popout) < SETTINGS_SHORTCUT_DEDUPE_WINDOW {
                guard.last_popout_at = None;
                return false;
            }
        }
        guard.last_menu_at = Some(now);
        true
    }

    fn should_emit_from_popout(&self, now: std::time::Instant) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return true;
        };
        if let Some(last_menu) = guard.last_menu_at {
            if now.saturating_duration_since(last_menu) < SETTINGS_SHORTCUT_DEDUPE_WINDOW {
                guard.last_menu_at = None;
                return false;
            }
        }
        guard.last_popout_at = Some(now);
        true
    }
}

#[derive(Default)]
struct LastFocusedWindow {
    label: std::sync::Mutex<Option<String>>,
}

impl LastFocusedWindow {
    fn set(&self, label: &str) {
        if let Ok(mut guard) = self.label.lock() {
            *guard = Some(label.to_string());
        }
    }

    fn clear_if(&self, label: &str) {
        if let Ok(mut guard) = self.label.lock() {
            if guard.as_deref() == Some(label) {
                *guard = None;
            }
        }
    }

    fn get(&self) -> Option<String> {
        self.label.lock().ok().and_then(|guard| guard.clone())
    }
}

/// Picks the target window label for a `MenuEventDispatch::FocusedWindow` menu action.
///
/// Prefers any window currently reporting `is_focused() == true`. On Windows, WebView2 child
/// HWND focus or native Win32 menu dismissal can leave every top-level window reporting
/// `is_focused() == false`, so fall back to the most recently focused open window and finally
/// `"main"` so View menu clicks (Zoom In/Out/Actual Size, Toggle Sidebar/List) never drop.
fn select_focused_menu_target<'a>(
    focused_label: Option<&'a str>,
    last_focused: Option<&'a str>,
    open_labels: &[&'a str],
) -> Option<&'a str> {
    if let Some(label) = focused_label {
        return Some(label);
    }
    if let Some(last) = last_focused {
        if open_labels.contains(&last) {
            return Some(last);
        }
    }
    if open_labels.contains(&"main") {
        return Some("main");
    }
    open_labels.first().copied()
}

fn focus_main_and_emit(app: &tauri::AppHandle, event_name: &str, action: &str) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
        let _ = app.emit_to(main.label(), event_name, action);
    }
}

pub(crate) fn focus_main_and_open_settings_from_popout(
    app: &tauri::AppHandle,
    dedupe: &SettingsMenuDedupe,
) {
    if dedupe.should_emit_from_popout(std::time::Instant::now()) {
        focus_main_and_emit(app, EVENT_MENU, MENU_ACTION_SETTINGS);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuEventDispatch {
    FocusedWindow {
        event: &'static str,
        action: &'static str,
    },
    MainWindow {
        event: &'static str,
        action: &'static str,
    },
    ExitApp,
}

fn resolve_menu_event(menu_id: &str) -> Option<MenuEventDispatch> {
    match menu_id {
        MENU_ID_SETTINGS => Some(MenuEventDispatch::MainWindow {
            event: EVENT_MENU,
            action: MENU_ACTION_SETTINGS,
        }),
        MENU_ID_CHECK_UPDATES => Some(MenuEventDispatch::MainWindow {
            event: EVENT_MENU,
            action: MENU_ACTION_CHECK_UPDATES,
        }),
        MENU_ID_ABOUT => Some(MenuEventDispatch::MainWindow {
            event: EVENT_MENU,
            action: MENU_ACTION_ABOUT,
        }),
        MENU_ID_RELEASE_NOTES => Some(MenuEventDispatch::MainWindow {
            event: EVENT_MENU,
            action: MENU_ACTION_RELEASE_NOTES,
        }),
        MENU_ID_EXIT => Some(MenuEventDispatch::ExitApp),
        "view_zoom_in" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://zoom",
            action: "in",
        }),
        "view_zoom_out" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://zoom",
            action: "out",
        }),
        "view_zoom_reset" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://zoom",
            action: "reset",
        }),
        "view_sidebar" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://pane",
            action: "sidebar",
        }),
        "view_list" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://pane",
            action: "list",
        }),
        "view_layout_three_pane" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://pane",
            action: "layout_three_pane",
        }),
        "view_layout_two_pane" => Some(MenuEventDispatch::FocusedWindow {
            event: "hearth://pane",
            action: "layout_two_pane",
        }),
        _ => None,
    }
}

/// Returns the top-level menu bar titles for the given platform.
///
/// - macOS: App menu (`Hearth Mail`), `Edit`, `View`, `Window`.
/// - Windows / non-macOS: `File`, `Edit`, `View`, `Window`, `Help`.
#[cfg_attr(not(test), allow(dead_code))]
fn top_level_menu_titles_for_platform(is_macos: bool) -> &'static [&'static str] {
    if is_macos {
        &["Hearth Mail", "Edit", "View", "Window"]
    } else {
        &["File", "Edit", "View", "Window", "Help"]
    }
}

/// Returns the menu item IDs inside the Windows `File` menu.
#[cfg_attr(not(test), allow(dead_code))]
fn windows_file_menu_item_ids() -> &'static [&'static str] {
    &[MENU_ID_SETTINGS, MENU_ID_EXIT]
}

/// Returns the menu item IDs inside the Windows `Help` menu.
#[cfg_attr(not(test), allow(dead_code))]
fn windows_help_menu_item_ids() -> &'static [&'static str] {
    &[MENU_ID_RELEASE_NOTES, MENU_ID_CHECK_UPDATES, MENU_ID_ABOUT]
}

/// Returns the label and native menu accelerator for `View -> Zoom In` on the given platform.
///
/// - macOS: `"Zoom In"` with native `CmdOrCtrl+=` (`⌘=`).
/// - Windows: display-only `"Zoom In\tCtrl++"` with no Win32 `HACCEL` entry. Tauri's Windows
///   `msg_hook` runs `TranslateAcceleratorW((*msg).hwnd, haccel, msg)` against the focused
///   WebView2 child HWND (not the subclassed top-level window), which can swallow matched keys
///   before WebView2 receives them without invoking `on_menu_event`. Zoom shortcuts are handled
///   directly in the webview keydown listener (main window and pop-outs), while clicking the
///   View menu item still emits `hearth://zoom`.
fn zoom_in_menu_spec_for_platform(is_macos: bool) -> (&'static str, Option<&'static str>) {
    if is_macos {
        ("Zoom In", Some("CmdOrCtrl+="))
    } else {
        ("Zoom In\tCtrl++", None)
    }
}

/// Returns the label and native menu accelerator for `View -> Zoom Out` on the given platform.
///
/// - macOS: `"Zoom Out"` with native `CmdOrCtrl+-` (`⌘-`).
/// - Windows: display-only `"Zoom Out\tCtrl+-"` with no Win32 `HACCEL` entry (handled in webview).
fn zoom_out_menu_spec_for_platform(is_macos: bool) -> (&'static str, Option<&'static str>) {
    if is_macos {
        ("Zoom Out", Some("CmdOrCtrl+-"))
    } else {
        ("Zoom Out\tCtrl+-", None)
    }
}

/// Returns the label and native menu accelerator for `View -> Actual Size` on the given platform.
///
/// - macOS: `"Actual Size"` with native `CmdOrCtrl+0` (`⌘0`).
/// - Windows: display-only `"Actual Size\tCtrl+Numpad0"` with no Win32 `HACCEL` entry (handled
///   in webview alongside `Ctrl+Shift+0`, while top-row `Ctrl+0..9` stay bound to accounts).
fn zoom_reset_menu_spec_for_platform(is_macos: bool) -> (&'static str, Option<&'static str>) {
    if is_macos {
        ("Actual Size", Some("CmdOrCtrl+0"))
    } else {
        ("Actual Size\tCtrl+Numpad0", None)
    }
}

/// Returns the menu accelerator for `View -> Actual Size` on the given platform.
#[cfg_attr(not(test), allow(dead_code))]
fn zoom_reset_accelerator_for_platform(is_macos: bool) -> Option<&'static str> {
    zoom_reset_menu_spec_for_platform(is_macos).1
}

/// Returns the menu accelerator for `View -> Toggle Sidebar` on the given platform.
///
/// On macOS this stays `CmdOrCtrl+Alt+S` (`⌘⌥S`). On Windows, Win32's `TranslateAcceleratorW`
/// cannot distinguish `AltGr` from `Ctrl+Alt`, so binding a native `Ctrl+Alt+S` accelerator
/// would swallow `AltGr+S` characters (e.g. Polish `ś`) before WebView2 receives them.
/// Plain `Ctrl+Alt+S` is still handled in the frontend with an `AltGraph` guard.
fn sidebar_accelerator_for_platform(is_macos: bool) -> Option<&'static str> {
    if is_macos {
        Some("CmdOrCtrl+Alt+S")
    } else {
        None
    }
}

fn build_app_menu(app: &tauri::App) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let settings = MenuItemBuilder::with_id(MENU_ID_SETTINGS, MENU_LABEL_SETTINGS)
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let check_updates =
        MenuItemBuilder::with_id(MENU_ID_CHECK_UPDATES, MENU_LABEL_CHECK_UPDATES).build(app)?;

    #[cfg(target_os = "macos")]
    let app_menu = SubmenuBuilder::new(app, "Hearth Mail")
        .item(&PredefinedMenuItem::about(app, None, None)?)
        .separator()
        .item(&settings)
        .item(&check_updates)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;

    #[cfg(not(target_os = "macos"))]
    let file_menu = {
        let exit_item = MenuItemBuilder::with_id(MENU_ID_EXIT, MENU_LABEL_EXIT).build(app)?;
        SubmenuBuilder::new(app, "File")
            .item(&settings)
            .separator()
            .item(&exit_item)
            .build()?
    };

    #[cfg(target_os = "macos")]
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    #[cfg(not(target_os = "macos"))]
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let (zoom_in_label, zoom_in_accel) = zoom_in_menu_spec_for_platform(cfg!(target_os = "macos"));
    let mut zoom_in_builder = MenuItemBuilder::with_id("view_zoom_in", zoom_in_label);
    if let Some(accel) = zoom_in_accel {
        zoom_in_builder = zoom_in_builder.accelerator(accel);
    }
    let zoom_in = zoom_in_builder.build(app)?;

    let (zoom_out_label, zoom_out_accel) =
        zoom_out_menu_spec_for_platform(cfg!(target_os = "macos"));
    let mut zoom_out_builder = MenuItemBuilder::with_id("view_zoom_out", zoom_out_label);
    if let Some(accel) = zoom_out_accel {
        zoom_out_builder = zoom_out_builder.accelerator(accel);
    }
    let zoom_out = zoom_out_builder.build(app)?;

    let (zoom_reset_label, zoom_reset_accel) =
        zoom_reset_menu_spec_for_platform(cfg!(target_os = "macos"));
    let mut zoom_reset_builder = MenuItemBuilder::with_id("view_zoom_reset", zoom_reset_label);
    if let Some(accel) = zoom_reset_accel {
        zoom_reset_builder = zoom_reset_builder.accelerator(accel);
    }
    let zoom_reset = zoom_reset_builder.build(app)?;

    let mut sidebar_builder = MenuItemBuilder::with_id("view_sidebar", "Toggle Sidebar");
    if let Some(accel) = sidebar_accelerator_for_platform(cfg!(target_os = "macos")) {
        sidebar_builder = sidebar_builder.accelerator(accel);
    }
    let sidebar = sidebar_builder.build(app)?;
    let list = MenuItemBuilder::with_id("view_list", "Toggle Thread List").build(app)?;
    let layout_three_pane =
        MenuItemBuilder::with_id("view_layout_three_pane", "3-Panel Split Layout").build(app)?;
    let layout_two_pane =
        MenuItemBuilder::with_id("view_layout_two_pane", "2-Panel Focus Layout").build(app)?;

    let view_builder = SubmenuBuilder::new(app, "View")
        .item(&sidebar)
        .item(&list)
        .separator()
        .item(&layout_three_pane)
        .item(&layout_two_pane)
        .separator()
        .item(&zoom_in)
        .item(&zoom_out)
        .item(&zoom_reset);
    #[cfg(target_os = "macos")]
    let view_builder = view_builder
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, None)?);
    let view_menu = view_builder.build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;
    #[cfg(target_os = "macos")]
    window_menu.set_as_windows_menu_for_nsapp()?;

    #[cfg(not(target_os = "macos"))]
    let help_menu = {
        let release_notes =
            MenuItemBuilder::with_id(MENU_ID_RELEASE_NOTES, MENU_LABEL_RELEASE_NOTES).build(app)?;
        let about = MenuItemBuilder::with_id(MENU_ID_ABOUT, MENU_LABEL_ABOUT).build(app)?;
        SubmenuBuilder::new(app, "Help")
            .item(&release_notes)
            .item(&check_updates)
            .separator()
            .item(&about)
            .build()?
    };

    let mut builder = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        builder = builder.item(&app_menu);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.item(&file_menu);
    }
    builder = builder.item(&edit_menu).item(&view_menu).item(&window_menu);
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.item(&help_menu);
    }
    builder.build()
}

fn evaluate_quit_guard(app_handle: &tauri::AppHandle) -> lifecycle::QuitDecision {
    let (in_flight, queued, allow_quit_with_queued) = app_handle
        .try_state::<AppState>()
        .map(|s| {
            if !s.is_storage_ready() {
                return (0, 0, false);
            }
            let intents_in_flight = hearth_core::count_in_flight_send_intents(&s.db).unwrap_or(0);
            let queue_sending = hearth_core::count_sending_sends(&s.db).unwrap_or(0);
            // AC 68: Scheduled messages are excluded from the quit prompt; only undo-window sends prompt.
            let queue_queued = hearth_core::count_undo_window_queued_sends(&s.db).unwrap_or(0);
            (
                intents_in_flight + queue_sending,
                queue_queued,
                s.allow_quit_with_queued(),
            )
        })
        .unwrap_or((0, 0, false));
    lifecycle::quit_guard_for_sends(in_flight, queued, allow_quit_with_queued)
}

struct QuitCleanupGuard;

impl Drop for QuitCleanupGuard {
    fn drop(&mut self) {
        platform_events::cleanup_platform_observers();
        lifecycle::cleanup_on_quit();
    }
}

/// Starts DB-dependent background workers (`SyncScheduler`, `SendDispatcher`, crash recovery,
/// reclassify, backfills) exactly once once local mail storage is unlocked and ready.
pub(crate) fn start_unlocked_runtime(app_handle: &tauri::AppHandle, state: AppState) {
    if !state.is_storage_ready() || !state.try_mark_runtime_started() {
        return;
    }

    // HEA-25: any send still marked pending after a prior crash has an
    // unknown delivery outcome until verified in Sent.
    let _ = hearth_core::recover_stale_pending_send_intents(
        &state.db,
        chrono::Duration::seconds(0),
    );
    // #121: any queued mutation left in `in_flight` after a prior crash or force-quit
    // must return to `pending` so the scheduler drains it on startup.
    let op_engine = hearth_ops::OpEngine::new(state.db.clone());
    let _ = op_engine.recover_in_flight_ops();
    // Recover any legacy transient `failed` ops back to `pending` so local changes are never lost.
    let _ = op_engine.recover_transient_failed_ops(chrono::Utc::now());
    // Phase 2 (AC 49): prune stale send_queue_attachments pins, released unpinned rows, and 0-ref blobs.
    let _ = hearth_core::sweep_startup_orphans(&state.db);
    state.sync_account_recovery_manifest();
    state.sync_scheduled_send_hint();

    // Phase 3 (AC 99, 105): sync OS background send helper with config and warn once if OS disabled it.
    sync_background_send_helper_on_startup(&state);

    let sink: Arc<dyn commands::HearthEventSink> =
        Arc::new(commands::TauriEventSink::new(app_handle.clone()));
    let _ = notifications::install_notification_delegate(app_handle.clone());
    let initial_notifications_enabled = state
        .read_config()
        .map(|cfg| cfg.notifications.enabled)
        .unwrap_or(false);
    let _ = notifications::request_permission_if_needed(
        &state.db,
        initial_notifications_enabled,
        state.demo_mode,
    );
    if !state.demo_mode
        && (state.db.needs_v6_reclassify().unwrap_or(false)
            || state.db.needs_v4_reclassify().unwrap_or(false))
    {
        let reclass_state = state.clone();
        let reclass_sink = Arc::clone(&sink);
        tauri::async_runtime::spawn(async move {
            if reclass_state.db.needs_v6_reclassify().unwrap_or(false) {
                let _ = commands::run_v6_reclassify_if_needed(
                    &reclass_state,
                    reclass_sink.as_ref(),
                )
                .await;
            }
            if reclass_state.db.needs_v4_reclassify().unwrap_or(false) {
                let _ = commands::run_v4_reclassify_if_needed(
                    &reclass_state,
                    reclass_sink.as_ref(),
                )
                .await;
            }
        });
    }
    let scheduler = sync_scheduler::SyncScheduler::spawn(state.clone(), Arc::clone(&sink));
    let scheduler_tx = scheduler.sender();
    state.set_sync_scheduler_sender(scheduler_tx.clone());
    {
        let wake_tx = scheduler_tx.clone();
        platform_events::register_wake_listener(Arc::new(move || {
            let _ = wake_tx.try_send(sync_scheduler::SyncTrigger::SystemWake);
        }));
        let net_tx = scheduler_tx;
        platform_events::register_network_listener(Arc::new(move |reachable| {
            let _ = net_tx.try_send(sync_scheduler::SyncTrigger::NetworkChanged { reachable });
        }));
    }
    app_handle.manage(scheduler);
    send_dispatcher::install_system_wake_observer(Arc::clone(&state.send_dispatcher_notify));
    let dispatcher = send_dispatcher::SendDispatcher::spawn(state.clone(), Arc::clone(&sink));
    app_handle.manage(dispatcher);
    {
        let backfill_state = state.clone();
        let backfill_sink = Arc::clone(&sink);
        tauri::async_runtime::spawn(async move {
            // Wait briefly so first paint completes without SQLite contention.
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            commands::run_contact_backfill_background(&backfill_state).await;
            contact_sources::migrate_legacy_google_other_contacts_cache(
                &backfill_state,
                Some(backfill_sink.as_ref()),
            )
            .await;
        });
    }
    if !state.demo_mode {
        let sent_backfill_state = state.clone();
        let sent_backfill_sink = Arc::clone(&sink);
        tauri::async_runtime::spawn(async move {
            // Start after initial Inbox sync gets going so Sent backfill never blocks Inbox.
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            commands::run_sent_backfill_background(&sent_backfill_state, sent_backfill_sink).await;
        });
    }
}

fn sync_background_send_helper_on_startup(state: &AppState) {
    let enabled = state
        .read_config()
        .map(|cfg| cfg.sending.background_send_helper_enabled)
        .unwrap_or(true);
    let status = state.send_helper.sync_with_config(enabled);
    match status.state {
        send_helper::BackgroundSendHelperState::DisabledInOs => {
            let already_notified = state
                .db
                .get_metadata(send_helper::METADATA_SEND_HELPER_DISABLED_NOTIFIED)
                .ok()
                .flatten()
                .as_deref()
                == Some("1");
            if !already_notified {
                if !state.demo_mode {
                    let spec = notifications::build_helper_os_disabled_notification();
                    let _ = notifications::deliver_scheduled_notification(&spec, false);
                }
                let _ = state
                    .db
                    .set_metadata(send_helper::METADATA_SEND_HELPER_DISABLED_NOTIFIED, "1");
            }
        }
        send_helper::BackgroundSendHelperState::Registered => {
            let _ = state
                .db
                .set_metadata(send_helper::METADATA_SEND_HELPER_DISABLED_NOTIFIED, "0");
        }
        _ => {}
    }
}

/// Evaluates the quit guard for an explicit quit request (e.g. Windows File -> Exit or tray Quit).
///
/// - `AllowQuit`: destroys pop-out windows, purges ephemeral preview files, and exits cleanly.
/// - `WarnPendingSends`: restores/focuses `main` and emits `hearth://quit-requested-with-in-flight`.
/// - `PromptQueuedSends`: restores/focuses `main` and emits `hearth://quit-requested-with-queued`.
pub(crate) fn request_quit_with_guard(app_handle: &tauri::AppHandle) {
    match evaluate_quit_guard(app_handle) {
        lifecycle::QuitDecision::AllowQuit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.prepare_clean_quit();
            }
            lifecycle::cleanup_on_quit();
            for (label, window) in app_handle.webview_windows() {
                if label != "main" {
                    let _ = window.destroy();
                }
            }
            app_handle.exit(0);
        }
        lifecycle::QuitDecision::WarnPendingSends {
            in_flight_count,
            message,
        } => {
            tray::restore_main_window(app_handle);
            let _ = app_handle.emit(
                events::EVENT_QUIT_REQUESTED_WITH_IN_FLIGHT,
                events::QuitRequestedWithInFlightEvent {
                    in_flight_count,
                    message,
                },
            );
        }
        lifecycle::QuitDecision::PromptQueuedSends { queued_count } => {
            tray::restore_main_window(app_handle);
            let _ = app_handle.emit(
                events::EVENT_QUIT_REQUESTED_WITH_QUEUED,
                events::QuitRequestedWithQueuedEvent { queued_count },
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Phase 3 (AC 97, 100): Dispatch `--background-send` BEFORE QuitCleanupGuard, AppState,
    // Tauri Builder, windows, Dock icon, tray icon, or Windows single-instance plugin.
    if background_send::is_background_send_requested() {
        let code = background_send::run_cli_main();
        std::process::exit(code);
    }

    let _quit_cleanup_guard = QuitCleanupGuard;

    if is_smoke_test_requested() {
        let rt = tokio::runtime::Runtime::new().expect("failed to start tokio runtime for smoke test");
        let code = rt.block_on(async {
            let db_path = state::resolve_db_path();
            let cfg_path = state::resolve_config_path();
            let secrets: Arc<dyn hearth_core::SecretStore> =
                Arc::new(hearth_core::InMemorySecretStore::new());
            let app_state = match AppState::from_paths_and_secrets(db_path, secrets, cfg_path, true)
            {
                Ok(s) => s,
                Err(err) => {
                    eprintln!("smoke test failed initializing AppState: {err}");
                    return 1;
                }
            };
            let exit_code = match smoke::run_smoke_test(app_state).await {
                Ok(report) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report)
                            .unwrap_or_else(|_| "{\"status\":\"ok\"}".to_string())
                    );
                    0
                }
                Err(err) => {
                    eprintln!("smoke test failed: {err}");
                    1
                }
            };
            lifecycle::cleanup_on_quit();
            exit_code
        });
        std::process::exit(code);
    }

    let app_state = AppState::from_env().expect("failed to initialize Hearth Mail state");
    app_state.acquire_full_app_lock();
    let scheduler_state = app_state.clone();

    let builder = tauri::Builder::default();
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        // Belt-and-suspenders: never focus or activate the app if a `--background-send` launch arrives.
        if background_send::args_request_background_send(&argv) {
            return;
        }
        if !notifications::handle_single_instance_notification_args(app, &argv) {
            mailto::handle_single_instance_args(app, &argv);
        }
    }));
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init());
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_notification::init());

    builder
        .manage(app_state)
        .manage(updater::UpdaterState::default())
        .manage(SettingsMenuDedupe::default())
        .manage(LastFocusedWindow::default())
        .manage(window_menu::WindowMenuState::default())
        .manage(mailto::MailtoQueueState::default())
        .manage(notifications::PendingScheduledNotificationState::default())
        .setup(move |app| {
            let startup_args: Vec<String> = std::env::args().collect();
            let _ = notifications::handle_startup_scheduled_notification_args(
                app.handle(),
                &startup_args,
            );
            let menu = build_app_menu(app)?;
            app.set_menu(menu)?;

            if let Some(main_window) = app.get_webview_window("main") {
                let initial_theme = scheduler_state
                    .read_config()
                    .map(|cfg| cfg.layout.theme)
                    .unwrap_or_default();
                window_craft::apply_main_window_startup_craft(&main_window, initial_theme);
            }

            if scheduler_state.is_storage_ready() {
                start_unlocked_runtime(app.handle(), scheduler_state.clone());
            } else if scheduler_state.is_storage_migrating() {
                let mig_state = scheduler_state.clone();
                let mig_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let (done_tx, mut done_rx) = tokio::sync::oneshot::channel::<()>();
                    let timer_state = mig_state.clone();
                    let timer_app = mig_app.clone();
                    let timer_handle = tauri::async_runtime::spawn(async move {
                        tokio::select! {
                            _ = &mut done_rx => {}
                            _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {
                                if let Some(visible) = timer_state.mark_migration_progress_visible() {
                                    let _ = timer_app.emit(events::EVENT_STORAGE_STATUS, visible);
                                }
                            }
                        }
                    });

                    let final_status = mig_state
                        .complete_pending_migration_at(&attachments::preview_cache_root(), None)
                        .await;
                    let _ = done_tx.send(());
                    let _ = timer_handle.await;

                    if final_status.status == events::StorageLifecycleState::Ready {
                        start_unlocked_runtime(&mig_app, mig_state.clone());
                    }
                    let _ = mig_app.emit(events::EVENT_STORAGE_STATUS, final_status);
                });
            }

            updater::spawn_auto_checker(app.handle().clone());
            mailto::setup_deep_link_handler(app);
            default_mail::ensure_registered_on_startup();
            #[cfg(target_os = "windows")]
            tray::setup_windows_tray(app)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            window_menu::handle_menu_event(app);
            let Some(dispatch) = resolve_menu_event(event.id().as_ref()) else {
                return;
            };
            match dispatch {
                MenuEventDispatch::MainWindow {
                    event: name,
                    action,
                } => {
                    if action == MENU_ACTION_SETTINGS
                        && app
                            .try_state::<SettingsMenuDedupe>()
                            .is_some_and(|dedupe| {
                                !dedupe.should_emit_from_menu(std::time::Instant::now())
                            })
                    {
                        return;
                    }
                    focus_main_and_emit(app, name, action);
                }
                MenuEventDispatch::FocusedWindow {
                    event: name,
                    action,
                } => {
                    let windows = app.webview_windows();
                    let focused_label = windows
                        .iter()
                        .find(|(_, window)| window.is_focused().unwrap_or(false))
                        .map(|(label, _)| label.as_str());
                    let last_focused = app
                        .try_state::<LastFocusedWindow>()
                        .and_then(|state| state.get());
                    let open_labels: Vec<&str> = windows.keys().map(String::as_str).collect();
                    if let Some(target_label) = select_focused_menu_target(
                        focused_label,
                        last_focused.as_deref(),
                        &open_labels,
                    ) {
                        let _ = app.emit_to(target_label, name, action);
                    }
                }
                MenuEventDispatch::ExitApp => {
                    request_quit_with_guard(app);
                }
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                popout::remember_geometry(window);
                let keep_running_in_tray = window
                    .try_state::<AppState>()
                    .and_then(|s| s.read_config().ok())
                    .map(|c| c.window.keep_running_in_tray)
                    .unwrap_or(true);
                match lifecycle::close_action_for_platform_with_tray(
                    window.label(),
                    cfg!(target_os = "macos"),
                    keep_running_in_tray,
                ) {
                    lifecycle::CloseAction::HideMainWindow => {
                        // Keep Hearth Mail running in the background (macOS Dock or Windows tray)
                        // so SyncScheduler continues syncing mail and notifications stay active.
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    lifecycle::CloseAction::QuitApp => {
                        // Windows with tray background mode disabled: closing the main window
                        // quits the app while honoring the pending/queued send interlock.
                        match evaluate_quit_guard(window.app_handle()) {
                            lifecycle::QuitDecision::AllowQuit => {
                                let app_handle = window.app_handle();
                                if let Some(state) = app_handle.try_state::<AppState>() {
                                    state.prepare_clean_quit();
                                }
                                lifecycle::cleanup_on_quit();
                                for (label, other) in app_handle.webview_windows() {
                                    if label != window.label() {
                                        let _ = other.destroy();
                                    }
                                }
                                app_handle.exit(0);
                            }
                            lifecycle::QuitDecision::WarnPendingSends {
                                in_flight_count,
                                message,
                            } => {
                                api.prevent_close();
                                let _ = window.unminimize();
                                let _ = window.show();
                                let _ = window.set_focus();
                                let _ = window.app_handle().emit(
                                    events::EVENT_QUIT_REQUESTED_WITH_IN_FLIGHT,
                                    events::QuitRequestedWithInFlightEvent {
                                        in_flight_count,
                                        message,
                                    },
                                );
                            }
                            lifecycle::QuitDecision::PromptQueuedSends { queued_count } => {
                                api.prevent_close();
                                let _ = window.unminimize();
                                let _ = window.show();
                                let _ = window.set_focus();
                                let _ = window.app_handle().emit(
                                    events::EVENT_QUIT_REQUESTED_WITH_QUEUED,
                                    events::QuitRequestedWithQueuedEvent { queued_count },
                                );
                            }
                        }
                    }
                    lifecycle::CloseAction::CloseWindow => {}
                }
            }
            if let WindowEvent::Focused(focused) = event {
                if *focused {
                    if let Some(last_focused) = window.try_state::<LastFocusedWindow>() {
                        last_focused.set(window.label());
                    }
                }
                window_menu::handle_window_focus_change(window, *focused);
                if let Some(scheduler) = window.try_state::<sync_scheduler::SyncScheduler>() {
                    scheduler.try_send(sync_scheduler::SyncTrigger::WindowFocused(*focused));
                }
            }
            if matches!(event, WindowEvent::Destroyed) {
                if let Some(last_focused) = window.try_state::<LastFocusedWindow>() {
                    last_focused.clear_if(window.label());
                }
                window_menu::handle_window_destroyed(window);
            }
        })
        .invoke_handler(tauri::generate_handler![
            popout::open_popout,
            popout::open_main_settings,
            commands::list_accounts,
            commands::list_account_tab_sources,
            commands::start_oauth_login,
            commands::remove_account,
            commands::test_imap_connection,
            commands::connect_imap_account,
            commands::reconnect_imap_account,
            commands::switch_account_to_app_password,
            commands::list_imap_account_configs,
            commands::trigger_sync,
            commands::get_sync_status,
            commands::notify_sync_trigger,
            commands::check_account_connection,
            commands::list_categories,
            commands::list_threads,
            commands::get_thread,
            attachments::open_attachment_in_provider,
            attachments::list_message_attachments,
            attachments::resolve_message_inline_images,
            attachments::save_message_attachment,
            attachments::preview_message_attachment,
            attachments::cancel_attachment_download,
            draft_attachments::pick_draft_attachments,
            draft_attachments::add_draft_attachment_from_path,
            draft_attachments::add_draft_attachment_from_bytes,
            draft_attachments::cancel_draft_attachment,
            draft_attachments::import_message_attachment_to_draft,
            draft_attachments::import_message_inline_image_to_draft,
            draft_attachments::list_draft_attachments,
            draft_attachments::get_draft_attachment_data_url,
            draft_attachments::get_draft_attachment_data_urls_batch,
            draft_attachments::preview_draft_attachment,
            draft_attachments::update_draft_attachment,
            draft_attachments::remove_draft_attachment,
            draft_attachments::release_draft_attachments,
            draft_attachments::reconcile_draft_attachments,
            draft_attachments::sweep_orphan_draft_attachments,
            draft_attachments::clone_draft_attachments,
            draft_attachments::migrate_draft_attachments_account,
            draft_sync::get_draft_sync_state,
            draft_sync::complete_draft_sync_disclosure,
            draft_sync::set_account_draft_sync,
            draft_sync::dismiss_account_draft_sync_notice,
            draft_sync::push_gmail_draft,
            draft_sync::pull_gmail_drafts,
            draft_sync::delete_gmail_draft,
            commands::enqueue_op,
            commands::undo_op,
            commands::list_unresolved_ops,
            commands::retry_failed_ops,
            commands::revert_move_category_sender_rule,
            commands::send_message,
            commands::check_send_intent,
            commands::list_pending_send_intents,
            commands::queue_send,
            commands::list_outbox,
            commands::list_scheduled_sends,
            commands::reschedule_queued_send,
            commands::cancel_scheduled_send,
            commands::restore_canceled_scheduled_send,
            commands::get_background_send_helper_status,
            commands::set_background_send_helper_enabled,
            commands::open_background_helper_os_settings,
            notifications::take_pending_scheduled_notification,
            commands::undo_queued_send,
            commands::edit_queued_send,
            commands::send_queued_now,
            commands::retry_queued_send,
            commands::send_all_queued_now,
            commands::confirm_quit_with_queued,
            commands::classify_thread,
            commands::classify_backlog,
            commands::check_classifier_health,
            classifier_lab::test_classify_sample,
            commands::list_sender_rules,
            commands::upsert_sender_rule,
            commands::delete_sender_rule,
            commands::list_sender_bundle_prefs,
            commands::set_sender_bundle_enabled,
            commands::list_smart_rules,
            commands::create_smart_rule,
            commands::update_smart_rule,
            commands::delete_smart_rule,
            commands::rerank_search,
            commands::generate_draft,
            commands::cancel_draft_request,
            thread_summary::summarize_thread,
            commands::get_config,
            commands::save_config,
            profile_portability::export_settings_profile,
            profile_portability::import_settings_profile,
            commands::get_privacy_badge,
            commands::list_network_log,
            commands::set_provider_secret,
            commands::has_provider_secret,
            commands::delete_provider_secret,
            commands::set_zoom,
            updater::check_for_update,
            updater::get_update_status,
            updater::get_release_notes,
            updater::get_whats_new_state,
            updater::set_whats_new_last_seen_version,
            updater::install_update,
            updater::get_install_location_status,
            updater::move_to_applications,
            updater::dismiss_move_to_applications,
            updater::relaunch_app,
            onboarding::get_gmail_oauth_client_status,
            onboarding::open_external_url,
            onboarding::open_email_link,
            unsubscribe::unsubscribe_thread,
            ai_discovery::discover_ai_servers,
            ai_models::fetch_ai_provider_models,
            connections_health::get_connections_health,
            commands::search_contacts,
            commands::forget_contact,
            commands::restore_contact,
            commands::list_forgotten_contacts,
            commands::get_contact_index_status,
            commands::set_contact_self_aliases,
            contact_sources::get_contact_sources_status,
            contact_sources::set_macos_contacts_enabled,
            contact_sources::refresh_macos_contacts,
            contact_sources::set_google_people_contacts_enabled,
            contact_sources::grant_google_people_contacts_access,
            contact_sources::refresh_google_people_contacts,
            contact_sources::dismiss_google_contacts_reconnect_banner,
            mailto::take_pending_mailto_links,
            default_mail::get_default_mail_app_status,
            default_mail::set_default_mail_app,
            commands::get_storage_status,
            commands::reset_encrypted_mail_cache,
            commands::retry_unlock_storage,
            window_menu::set_window_menu_visible,
            window_craft::start_window_drag,
            window_menu::toggle_window_menu,
            commands::list_spaces,
            commands::create_space,
            commands::update_space,
            commands::delete_space,
            commands::assign_account_space,
            commands::get_active_space,
            commands::set_active_space,
            commands::plan_sweep,
            commands::commit_sweep_run,
            commands::undo_sweep_run,
            commands::list_sweep_runs,
            commands::list_calendars,
            commands::create_calendar,
            commands::update_calendar,
            commands::delete_calendar,
            commands::list_calendar_events,
            commands::create_calendar_event,
            commands::update_calendar_event,
            commands::delete_calendar_event,
            commands::get_private_event_note,
            commands::set_private_event_note,
            commands::import_ics_events,
            commands::export_calendar_ics,
            commands::test_caldav_connection,
            commands::connect_caldav_account,
            commands::list_caldav_accounts,
            commands::remove_caldav_account,
            commands::sync_caldav_calendars,
            commands::list_google_calendar_accounts,
            commands::connect_google_calendar,
            commands::disconnect_google_calendar,
            commands::sync_google_calendars,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Hearth Mail")
        .run(|app_handle, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = event
            {
                if let Some(main) = app_handle.get_webview_window("main") {
                    let main_visible = main.is_visible().unwrap_or(false);
                    if lifecycle::should_restore_main_on_reopen(has_visible_windows, main_visible) {
                        let _ = main.unminimize();
                        let _ = main.show();
                        let _ = main.set_focus();
                    }
                }
            }
            if let tauri::RunEvent::ExitRequested { ref api, code, .. } = event {
                if code.is_none() {
                    match evaluate_quit_guard(app_handle) {
                        lifecycle::QuitDecision::AllowQuit => {
                            if let Some(state) = app_handle.try_state::<AppState>() {
                                state.prepare_clean_quit();
                            }
                            lifecycle::cleanup_on_quit();
                        }
                        lifecycle::QuitDecision::WarnPendingSends {
                            in_flight_count,
                            message,
                        } => {
                            api.prevent_exit();
                            tray::restore_main_window(app_handle);
                            let _ = app_handle.emit(
                                events::EVENT_QUIT_REQUESTED_WITH_IN_FLIGHT,
                                events::QuitRequestedWithInFlightEvent {
                                    in_flight_count,
                                    message,
                                },
                            );
                        }
                        lifecycle::QuitDecision::PromptQueuedSends { queued_count } => {
                            api.prevent_exit();
                            tray::restore_main_window(app_handle);
                            let _ = app_handle.emit(
                                events::EVENT_QUIT_REQUESTED_WITH_QUEUED,
                                events::QuitRequestedWithQueuedEvent { queued_count },
                            );
                        }
                    }
                }
            }
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.prepare_clean_quit();
                }
                lifecycle::cleanup_on_quit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{validate_send_request, SendMessageRequest};
    use hearth_core::{
        AppConfig, ClassifierProfile, ClassifierProfileKind, EmailAddress, HearthError,
        InMemorySecretStore, NetworkLogPurpose,
    };
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;

    #[test]
    fn send_command_requires_explicit_user_confirmation() {
        let req = SendMessageRequest {
            account_id: "acc-1".to_string(),
            to: vec![EmailAddress {
                name: None,
                email: "friend@example.com".to_string(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: "Hello".to_string(),
            body_text: "Test".to_string(),
            body_html: None,
            in_reply_to_message_id: None,
            thread_id: None,
            user_confirmed_send: false,
            attachment_ids: vec![],
            gmail_draft_id: None,
        };
        assert!(matches!(
            validate_send_request(req),
            Err(HearthError::ExplicitSendConfirmationRequired)
        ));
    }

    #[test]
    fn app_state_updates_and_persists_config() {
        let dir = std::env::temp_dir().join(format!("hearth-tauri-test-{}", uuid::Uuid::new_v4()));
        let cfg_path = dir.join("config.toml");
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, cfg_path.clone());

        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        let saved = state.update_config(cfg).unwrap();
        assert!(saved.privacy.local_only_mode);
        assert!(cfg_path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn onboarding_reset_persists_in_config_file() {
        let dir = std::env::temp_dir().join(format!("hearth-reset-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("config.toml");
        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), path.clone());
        let mut config = state.read_config().unwrap();
        config.onboarding.completed = true;
        state.update_config(config.clone()).unwrap();
        config.onboarding.completed = false;
        state.update_config(config).unwrap();
        assert!(!hearth_core::load_config(&path).unwrap().onboarding.completed);
        assert!(std::fs::read_to_string(&path).unwrap().contains("completed = false"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn provider_factory_returns_expected_mail_provider() {
        let gmail = commands::provider_for_kind(hearth_core::MailProviderKind::Gmail);
        assert_eq!(gmail.id(), "gmail");
        let imap = commands::provider_for_kind(hearth_core::MailProviderKind::Imap);
        assert_eq!(imap.id(), "imap");
        let outlook = commands::provider_for_kind(hearth_core::MailProviderKind::Outlook);
        assert_eq!(outlook.id(), "outlook");
    }

    #[test]
    fn command_and_event_constants_are_non_empty_and_unique() {
        let mut sorted = ALL_COMMAND_NAMES.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), ALL_COMMAND_NAMES.len());

        let events = [
            events::EVENT_SYNC_PROGRESS,
            events::EVENT_SYNC_HEALTH_CHANGED,
            events::EVENT_THREAD_UPDATED,
            events::EVENT_OP_STATUS,
            events::EVENT_NETWORK_LOGGED,
            events::EVENT_PROVIDER_HEALTH,
            events::EVENT_CONFIG_UPDATED,
            events::EVENT_UPDATE_STATUS,
            events::EVENT_OAUTH_COMPLETE,
            events::EVENT_ACCOUNT_AUTH_CHANGED,
            events::EVENT_NOTIFICATION_OPEN_THREAD,
            events::EVENT_NOTIFICATION_OPEN_SCHEDULED,
            events::EVENT_CONTACT_SOURCES_UPDATED,
            events::EVENT_SEND_QUEUE_CHANGED,
            events::EVENT_QUIT_REQUESTED_WITH_QUEUED,
            events::EVENT_QUIT_REQUESTED_WITH_IN_FLIGHT,
            events::EVENT_MAILTO_OPEN,
            events::EVENT_STORAGE_STATUS,
            events::EVENT_DRAFT_ATTACHMENT_PROGRESS,
            EVENT_MENU,
        ];
        for e in events {
            assert!(e.starts_with("hearth://"));
        }
        let mut sorted_events = events.to_vec();
        sorted_events.sort_unstable();
        sorted_events.dedup();
        assert_eq!(sorted_events.len(), events.len());
    }

    #[test]
    fn menu_event_dispatch_routes_app_menu_to_main_and_view_menu_to_focused() {
        assert_eq!(MENU_LABEL_SETTINGS, "Settings\u{2026}");
        assert_eq!(MENU_LABEL_CHECK_UPDATES, "Check for Updates\u{2026}");
        assert!(!MENU_LABEL_SETTINGS.contains("..."));
        assert!(!MENU_LABEL_CHECK_UPDATES.contains("..."));

        assert_eq!(
            resolve_menu_event(MENU_ID_SETTINGS),
            Some(MenuEventDispatch::MainWindow {
                event: "hearth://menu",
                action: "settings",
            })
        );
        assert_eq!(
            resolve_menu_event(MENU_ID_CHECK_UPDATES),
            Some(MenuEventDispatch::MainWindow {
                event: "hearth://menu",
                action: "check_updates",
            })
        );
        assert_eq!(
            resolve_menu_event(MENU_ID_ABOUT),
            Some(MenuEventDispatch::MainWindow {
                event: "hearth://menu",
                action: "about",
            })
        );
        assert_eq!(
            resolve_menu_event(MENU_ID_RELEASE_NOTES),
            Some(MenuEventDispatch::MainWindow {
                event: "hearth://menu",
                action: "release_notes",
            })
        );
        assert_eq!(
            resolve_menu_event(MENU_ID_EXIT),
            Some(MenuEventDispatch::ExitApp)
        );
        assert_eq!(
            resolve_menu_event("view_zoom_in"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://zoom",
                action: "in",
            })
        );
        assert_eq!(
            resolve_menu_event("view_zoom_out"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://zoom",
                action: "out",
            })
        );
        assert_eq!(
            resolve_menu_event("view_zoom_reset"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://zoom",
                action: "reset",
            })
        );
        assert_eq!(
            resolve_menu_event("view_sidebar"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://pane",
                action: "sidebar",
            })
        );
        assert_eq!(
            resolve_menu_event("view_list"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://pane",
                action: "list",
            })
        );
        assert_eq!(
            resolve_menu_event("view_layout_three_pane"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://pane",
                action: "layout_three_pane",
            })
        );
        assert_eq!(
            resolve_menu_event("view_layout_two_pane"),
            Some(MenuEventDispatch::FocusedWindow {
                event: "hearth://pane",
                action: "layout_two_pane",
            })
        );
        assert_eq!(resolve_menu_event("unknown_item"), None);
        assert_eq!(resolve_menu_event(tray::TRAY_MENU_ID_OPEN), None);
        assert_eq!(resolve_menu_event(tray::TRAY_MENU_ID_SYNC), None);
        assert_eq!(resolve_menu_event(tray::TRAY_MENU_ID_QUIT), None);
    }

    #[test]
    fn windows_menu_has_file_and_help_and_binds_numpad0_zoom_reset() {
        // macOS menus and accelerators remain unchanged
        assert_eq!(
            top_level_menu_titles_for_platform(true),
            &["Hearth Mail", "Edit", "View", "Window"]
        );
        assert_eq!(
            zoom_in_menu_spec_for_platform(true),
            ("Zoom In", Some("CmdOrCtrl+="))
        );
        assert_eq!(
            zoom_out_menu_spec_for_platform(true),
            ("Zoom Out", Some("CmdOrCtrl+-"))
        );
        assert_eq!(
            zoom_reset_menu_spec_for_platform(true),
            ("Actual Size", Some("CmdOrCtrl+0"))
        );
        assert_eq!(zoom_reset_accelerator_for_platform(true), Some("CmdOrCtrl+0"));
        assert_eq!(
            sidebar_accelerator_for_platform(true),
            Some("CmdOrCtrl+Alt+S")
        );

        // Windows menus add File (Settings, Exit) and Help (Release Notes, Check for Updates, About)
        assert_eq!(
            top_level_menu_titles_for_platform(false),
            &["File", "Edit", "View", "Window", "Help"]
        );
        assert_eq!(
            windows_file_menu_item_ids(),
            &[MENU_ID_SETTINGS, MENU_ID_EXIT]
        );
        assert_eq!(
            windows_help_menu_item_ids(),
            &[MENU_ID_RELEASE_NOTES, MENU_ID_CHECK_UPDATES, MENU_ID_ABOUT]
        );
        assert_eq!(MENU_LABEL_EXIT, "Exit");
        assert_eq!(MENU_LABEL_ABOUT, "About Hearth Mail");
        assert_eq!(MENU_LABEL_RELEASE_NOTES, "Release Notes");
        // Windows zoom items show shortcut hints via `\t` without Win32 HACCEL bindings so
        // TranslateAcceleratorW never swallows keys before WebView2 receives them.
        assert_eq!(
            zoom_in_menu_spec_for_platform(false),
            ("Zoom In\tCtrl++", None)
        );
        assert_eq!(
            zoom_out_menu_spec_for_platform(false),
            ("Zoom Out\tCtrl+-", None)
        );
        assert_eq!(
            zoom_reset_menu_spec_for_platform(false),
            ("Actual Size\tCtrl+Numpad0", None)
        );
        assert_eq!(zoom_reset_accelerator_for_platform(false), None);
        // AltGr guard on Toggle Sidebar stays intact
        assert_eq!(sidebar_accelerator_for_platform(false), None);
    }

    #[test]
    fn focused_menu_target_falls_back_to_last_focused_and_main_window() {
        let open = ["main", "thread-1"];
        assert_eq!(
            select_focused_menu_target(Some("thread-1"), Some("main"), &open),
            Some("thread-1")
        );
        // When WebView2 child focus leaves is_focused() false, prefer the last focused window.
        assert_eq!(
            select_focused_menu_target(None, Some("thread-1"), &open),
            Some("thread-1")
        );
        // Closed pop-out falls back to main.
        assert_eq!(
            select_focused_menu_target(None, Some("thread-closed"), &open),
            Some("main")
        );
        assert_eq!(select_focused_menu_target(None, None, &open), Some("main"));
        assert_eq!(
            select_focused_menu_target(None, None, &["compose-1"]),
            Some("compose-1")
        );
        assert_eq!(select_focused_menu_target(None, None, &[]), None);
    }

    #[test]
    fn settings_menu_dedupe_suppresses_paired_popout_and_menu_within_window() {
        let dedupe = SettingsMenuDedupe::default();
        let t0 = std::time::Instant::now();

        // Repeated menu clicks with no popout command always emit.
        assert!(dedupe.should_emit_from_menu(t0));
        assert!(dedupe.should_emit_from_menu(t0 + std::time::Duration::from_millis(20)));

        // Menu first, then popout within 500ms: popout is skipped and consumes the pair.
        assert!(!dedupe.should_emit_from_popout(t0 + std::time::Duration::from_millis(40)));
        // A later popout shortcut without a companion menu event emits normally.
        let t1 = t0 + std::time::Duration::from_millis(60);
        assert!(dedupe.should_emit_from_popout(t1));
        // Companion menu event within 500ms of that popout shortcut is skipped.
        assert!(!dedupe.should_emit_from_menu(t1 + std::time::Duration::from_millis(10)));

        // After the 500ms window expires, both sources emit independently again.
        let t2 = t1 + std::time::Duration::from_millis(600);
        assert!(dedupe.should_emit_from_popout(t2));
        assert!(dedupe.should_emit_from_menu(t2 + std::time::Duration::from_millis(500)));
    }

    #[tokio::test]
    async fn end_to_end_smoke_test_with_mock_jev_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock jev listener");
        let addr = listener.local_addr().unwrap();

        let server_handle = std::thread::spawn(move || {
            for _ in 0..16 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                while let Ok(n) = stream.read(&mut tmp) {
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let end = pos + 4;
                            header_end = Some(end);
                            let headers = String::from_utf8_lossy(&req_buf[..pos]);
                            for line in headers.lines().skip(1) {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse::<usize>().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if req_buf.len() >= end + content_length {
                            break;
                        }
                    }
                }
                let req_str = String::from_utf8_lossy(&req_buf);
                let first_line = req_str.lines().next().unwrap_or("");

                let body = if first_line.contains("/v1/chat/completions") {
                    serde_json::json!({
                        "id": "chatcmpl-mock",
                        "model": "qwen2.5:7b",
                        "choices": [{
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": "Thanks for the update — the 150ms SQLite target holds for multi-account sync."
                            },
                            "finish_reason": "stop"
                        }]
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "request_id": "mock-req",
                        "provider_id": "mock-jev",
                        "model": "clef-flash",
                        "label": "receipts",
                        "confidence": 0.94,
                        "scores": [
                            { "label": "receipts", "probability": 0.94 },
                            { "label": "notifications", "probability": 0.06 }
                        ],
                        "raw_score": null,
                        "latency_ms": 12,
                        "leaves_device": false
                    })
                    .to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-smoke-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        cfg.drafting.active = "local".to_string();
        cfg.drafting.profiles.insert(
            "local".to_string(),
            hearth_core::DraftProfile {
                kind: hearth_core::DraftProfileKind::OpenaiCompatible,
                base_url: Some(format!("http://{addr}/v1")),
                model: Some("qwen2.5:7b".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_demo_for_test(cfg_path);
        let report = smoke::run_smoke_test(state.clone()).await.expect("smoke test succeeds");

        assert_eq!(report.status, "ok");
        assert_eq!(report.accounts_synced, 2);
        assert!(report.threads_synced >= 16);
        assert_eq!(report.visible_categories_count, 11);
        assert!(report.deterministic_rules_zero_network_verified);
        assert!(report.sender_learning_and_undo_verified);
        assert!(report.manual_move_preserved_on_reclassify);
        assert!(report.robinhood_demo_alerts_count >= 7);
        assert_eq!(report.classified_label.as_deref(), Some("receipts"));
        assert!(report.network_log_classify_entries >= 1);
        assert!(report.archived_then_restored);
        assert!(report.draft_length > 0);
        assert!(report.manual_send_guard_verified);
        assert_eq!(report.op_queue_send_rows, 0);
        assert_eq!(report.network_log_send_rows, 0);

        let logs = state.db.list_network_log(20).unwrap();
        assert!(logs.iter().any(|e| e.purpose == NetworkLogPurpose::Classify));
        assert!(logs.iter().any(|e| e.purpose == NetworkLogPurpose::Draft));

        drop(server_handle);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
