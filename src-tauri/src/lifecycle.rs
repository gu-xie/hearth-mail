//! macOS close & quit semantics (HEA-42, superseding HEA-35):
//! match native macOS Mail.app behavior.
//!
//! - Closing the `main` window (red button / ⌘W) hides it instead of quitting so
//!   the app stays in the Dock and `SyncScheduler` keeps syncing mail in the
//!   background (and pop-out windows retain the inbox op-queue & Undo owner).
//! - Clicking the Dock icon (`RunEvent::Reopen`) re-shows and focuses `main`.
//! - Closing a pop-out window (`thread-*`, `compose-*`, `reply-*`) closes that
//!   window normally without quitting the app.
//! - Explicit ⌘Q / Hearth Mail → Quit exits the process cleanly, unless an
//!   in-flight send is active (HEA-25 interlock).

/// Action to take when a window receives `WindowEvent::CloseRequested`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Hide the main window and keep the app running in the background for sync (macOS).
    HideMainWindow,
    /// Quit the application cleanly when closing the main window (Windows / non-macOS).
    QuitApp,
    /// Allow the window (e.g. a pop-out) to close normally.
    CloseWindow,
}

/// Decides how to handle `CloseRequested` for `label` on macOS.
pub fn close_action(label: &str) -> CloseAction {
    close_action_for_platform(label, true)
}

/// Decides how to handle `CloseRequested` for `label` on the given platform.
///
/// - macOS: closing `main` hides it for background sync; pop-outs close normally.
/// - Windows / non-macOS: closing `main` quits the app unless tray background mode
///   is enabled via [`close_action_for_platform_with_tray`]; pop-outs close normally.
pub fn close_action_for_platform(label: &str, is_macos: bool) -> CloseAction {
    close_action_for_platform_with_tray(label, is_macos, false)
}

/// Decides how to handle `CloseRequested` for `label` on the given platform,
/// honoring the Windows `keep_running_in_tray` preference.
///
/// - Non-`"main"` labels (pop-outs): always `CloseWindow`.
/// - macOS (`is_macos == true`): always `HideMainWindow` (ignores `keep_running_in_tray`).
/// - Windows / non-macOS (`is_macos == false`): `HideMainWindow` when `keep_running_in_tray`
///   is `true`, otherwise `QuitApp`.
pub fn close_action_for_platform_with_tray(
    label: &str,
    is_macos: bool,
    keep_running_in_tray: bool,
) -> CloseAction {
    if label != "main" {
        return CloseAction::CloseWindow;
    }
    if is_macos || keep_running_in_tray {
        CloseAction::HideMainWindow
    } else {
        CloseAction::QuitApp
    }
}

/// True when `RunEvent::Reopen` (macOS Dock click) should restore and focus the
/// main window. Always restores when no window is visible, and also brings back
/// a hidden main window on explicit Dock click.
pub fn should_restore_main_on_reopen(has_visible_windows: bool, main_is_visible: bool) -> bool {
    !has_visible_windows || !main_is_visible
}

/// Pop-out windows are those whose label identifies a detached thread, compose
/// or reply editor. The main window is never a pop-out.
pub fn is_popout_label(label: &str) -> bool {
    label.starts_with("thread-") || label.starts_with("compose-") || label.starts_with("reply-")
}

/// Decision for the quit-time pending-send interlock (HEA-25 / HEA-42 / #149).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuitDecision {
    /// No sends are in flight (and either no queued sends exist or the user chose Keep queued); quitting may proceed.
    AllowQuit,
    /// One or more sends are actively in flight; warn the user and prevent silent drop.
    WarnPendingSends {
        in_flight_count: usize,
        message: String,
    },
    /// No sends are actively in flight, but one or more delayed sends are still queued; prompt the user.
    PromptQueuedSends {
        queued_count: usize,
    },
}

impl QuitDecision {
    pub fn should_prevent_quit(&self) -> bool {
        matches!(
            self,
            Self::WarnPendingSends { .. } | Self::PromptQueuedSends { .. }
        )
    }
}

/// Evaluates whether quitting must be prevented when `in_flight_count` sends
/// are still in progress (`hearth_core::outbox::count_in_flight_send_intents`).
pub fn quit_guard_for_pending_sends(in_flight_count: usize) -> QuitDecision {
    quit_guard_for_sends(in_flight_count, 0, false)
}

/// Evaluates quit behavior considering both actively in-flight sends (checked first)
/// and delayed `send_queue` rows waiting in `queued` state.
pub fn quit_guard_for_sends(
    in_flight_count: usize,
    queued_count: usize,
    allow_quit_with_queued: bool,
) -> QuitDecision {
    if in_flight_count > 0 {
        let message = if in_flight_count == 1 {
            "1 message is still sending. Wait for delivery to finish before quitting.".to_string()
        } else {
            format!(
                "{in_flight_count} messages are still sending. Wait for delivery to finish before quitting."
            )
        };
        QuitDecision::WarnPendingSends {
            in_flight_count,
            message,
        }
    } else if queued_count > 0 && !allow_quit_with_queued {
        QuitDecision::PromptQueuedSends { queued_count }
    } else {
        QuitDecision::AllowQuit
    }
}

/// Purges ephemeral attachment preview files and in-memory preview caches on app exit so
/// zero plaintext attachment data remains on disk after Hearth Mail quits.
pub fn cleanup_on_quit() {
    cleanup_on_quit_at(&crate::attachments::preview_cache_root());
}

/// Testable variant of [`cleanup_on_quit`] operating on an explicit preview cache root.
pub fn cleanup_on_quit_at(preview_cache_root: &std::path::Path) {
    crate::attachments::clear_memory_preview_cache();
    let _ = crate::attachments::clear_preview_cache_at(preview_cache_root);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_main_hides_it_for_background_sync_while_popouts_close() {
        assert_eq!(close_action("main"), CloseAction::HideMainWindow);
        assert_eq!(
            close_action_for_platform("main", true),
            CloseAction::HideMainWindow
        );
        for label in ["thread-1", "compose-2", "reply-3"] {
            assert_eq!(close_action(label), CloseAction::CloseWindow);
            assert_eq!(
                close_action_for_platform(label, true),
                CloseAction::CloseWindow
            );
        }
    }

    #[test]
    fn closing_main_quits_on_windows_while_popouts_close() {
        assert_eq!(
            close_action_for_platform("main", false),
            CloseAction::QuitApp
        );
        for label in ["thread-1", "compose-2", "reply-3"] {
            assert_eq!(
                close_action_for_platform(label, false),
                CloseAction::CloseWindow
            );
        }
    }

    #[test]
    fn tray_preference_controls_windows_close_without_changing_macos() {
        // macOS always hides main and closes pop-outs regardless of keep_running_in_tray.
        for keep_in_tray in [true, false] {
            assert_eq!(
                close_action_for_platform_with_tray("main", true, keep_in_tray),
                CloseAction::HideMainWindow
            );
            for label in ["thread-1", "compose-2", "reply-3"] {
                assert_eq!(
                    close_action_for_platform_with_tray(label, true, keep_in_tray),
                    CloseAction::CloseWindow
                );
            }
        }

        // Windows with tray enabled (default): closing main hides to tray; pop-outs close normally.
        assert_eq!(
            close_action_for_platform_with_tray("main", false, true),
            CloseAction::HideMainWindow
        );
        for label in ["thread-1", "compose-2", "reply-3"] {
            assert_eq!(
                close_action_for_platform_with_tray(label, false, true),
                CloseAction::CloseWindow
            );
        }

        // Windows with tray disabled: closing main quits app; pop-outs still close normally.
        assert_eq!(
            close_action_for_platform_with_tray("main", false, false),
            CloseAction::QuitApp
        );
        for label in ["thread-1", "compose-2", "reply-3"] {
            assert_eq!(
                close_action_for_platform_with_tray(label, false, false),
                CloseAction::CloseWindow
            );
        }
    }

    #[test]
    fn dock_reopen_restores_hidden_main_window() {
        assert!(should_restore_main_on_reopen(false, false));
        assert!(should_restore_main_on_reopen(true, false));
        assert!(!should_restore_main_on_reopen(true, true));
    }

    #[test]
    fn popout_labels_are_recognized_without_swallowing_main() {
        assert!(is_popout_label("thread-9"));
        assert!(is_popout_label("compose-1"));
        assert!(is_popout_label("reply-2"));
        assert!(!is_popout_label("main"));
        assert!(!is_popout_label("thread"));
    }

    #[test]
    fn quit_guard_allows_quit_when_no_sends_are_in_flight() {
        let decision = quit_guard_for_pending_sends(0);
        assert_eq!(decision, QuitDecision::AllowQuit);
        assert!(!decision.should_prevent_quit());
    }

    #[test]
    fn quit_guard_warns_and_prevents_silent_drop_when_sends_are_in_flight() {
        let single = quit_guard_for_pending_sends(1);
        assert!(single.should_prevent_quit());
        assert_eq!(
            single,
            QuitDecision::WarnPendingSends {
                in_flight_count: 1,
                message: "1 message is still sending. Wait for delivery to finish before quitting."
                    .to_string(),
            }
        );

        let multi = quit_guard_for_pending_sends(3);
        assert!(multi.should_prevent_quit());
        match multi {
            QuitDecision::WarnPendingSends {
                in_flight_count,
                message,
            } => {
                assert_eq!(in_flight_count, 3);
                assert!(message.contains("3 messages are still sending"));
            }
            QuitDecision::AllowQuit | QuitDecision::PromptQueuedSends { .. } => {
                panic!("expected WarnPendingSends")
            }
        }
    }

    #[test]
    fn quit_guard_prioritizes_in_flight_then_prompts_for_queued_unless_keep_queued_allowed() {
        // In-flight takes precedence even when queued rows also exist and keep_queued was set.
        let both = quit_guard_for_sends(1, 2, true);
        assert!(both.should_prevent_quit());
        assert!(matches!(
            both,
            QuitDecision::WarnPendingSends {
                in_flight_count: 1,
                ..
            }
        ));

        // Queued only -> prompts user with count.
        let queued = quit_guard_for_sends(0, 2, false);
        assert!(queued.should_prevent_quit());
        assert_eq!(queued, QuitDecision::PromptQueuedSends { queued_count: 2 });

        // User confirmed Keep queued -> allow exit.
        let keep = quit_guard_for_sends(0, 2, true);
        assert!(!keep.should_prevent_quit());
        assert_eq!(keep, QuitDecision::AllowQuit);

        // Neither in-flight nor queued -> allow exit.
        let clean = quit_guard_for_sends(0, 0, false);
        assert!(!clean.should_prevent_quit());
        assert_eq!(clean, QuitDecision::AllowQuit);
    }

    #[test]
    fn cleanup_on_quit_removes_all_plaintext_preview_files_from_disk() {
        let root =
            std::env::temp_dir().join(format!("hearth-quit-cleanup-{}", uuid::Uuid::new_v4()));
        let nested = root.join("item-hash");
        std::fs::create_dir_all(&nested).unwrap();
        let preview_file = nested.join("statement.pdf");
        std::fs::write(&preview_file, b"CONFIDENTIAL-PREVIEW-BYTES").unwrap();
        std::fs::write(root.join("item-hash.meta.json"), b"{\"filename\":\"statement.pdf\"}")
            .unwrap();
        assert!(preview_file.exists());

        cleanup_on_quit_at(&root);

        assert!(
            !root.exists(),
            "preview cache directory must be completely removed on quit"
        );
    }
}
