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
    /// Hide the main window and keep the app running in the background for sync.
    HideMainWindow,
    /// Allow the window (e.g. a pop-out) to close normally.
    CloseWindow,
}

/// Decides how to handle `CloseRequested` for `label` on macOS.
pub fn close_action(label: &str) -> CloseAction {
    if label == "main" {
        CloseAction::HideMainWindow
    } else {
        CloseAction::CloseWindow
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

/// Decision for the quit-time pending-send interlock (HEA-25 / HEA-42).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuitDecision {
    /// No sends are in flight; quitting may proceed.
    AllowQuit,
    /// One or more sends are actively in flight; warn the user and prevent silent drop.
    WarnPendingSends {
        in_flight_count: usize,
        message: String,
    },
}

impl QuitDecision {
    pub fn should_prevent_quit(&self) -> bool {
        matches!(self, Self::WarnPendingSends { .. })
    }
}

/// Evaluates whether quitting must be prevented when `in_flight_count` sends
/// are still in progress (`hearth_core::outbox::count_in_flight_send_intents`).
pub fn quit_guard_for_pending_sends(in_flight_count: usize) -> QuitDecision {
    if in_flight_count == 0 {
        QuitDecision::AllowQuit
    } else {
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_main_hides_it_for_background_sync_while_popouts_close() {
        assert_eq!(close_action("main"), CloseAction::HideMainWindow);
        for label in ["thread-1", "compose-2", "reply-3"] {
            assert_eq!(close_action(label), CloseAction::CloseWindow);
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
            QuitDecision::AllowQuit => panic!("expected WarnPendingSends"),
        }
    }
}
