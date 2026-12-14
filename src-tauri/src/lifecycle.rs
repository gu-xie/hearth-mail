//! macOS quit semantics (HEA-35): the process must not outlive its last window.
//!
//! Closing the main window while pop-outs exist keeps the inbox alive because the
//! inbox owns the operation queue and Undo for every pop-out. Once the last
//! webview window is gone, the app exits instead of lingering in the background
//! with a live menu bar and sync scheduler.

/// True when closing this window must be prevented and the window minimized
/// instead: the main window while any pop-out window still needs the inbox.
pub fn prevent_close_and_minimize(label: &str, popout_open: bool) -> bool {
    label == "main" && popout_open
}

/// True when the application should exit because no webview window remains.
pub fn exit_on_destroy(remaining_webview_windows: usize) -> bool {
    remaining_webview_windows == 0
}

/// Pop-out windows are those whose label identifies a detached thread, compose
/// or reply editor. The main window is never a pop-out.
pub fn is_popout_label(label: &str) -> bool {
    label.starts_with("thread-") || label.starts_with("compose-") || label.starts_with("reply-")
}

/// Decision for the quit-time / last-window-close pending-send interlock (HEA-25 / HEA-35).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuitDecision {
    /// No sends are in flight; quitting or closing the last window may proceed.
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

/// Evaluates whether quitting must be prevented/warned when `in_flight_count` sends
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

/// Combines last-window exit semantics with the in-flight send interlock.
pub fn can_exit_on_destroy(remaining_webview_windows: usize, in_flight_sends: usize) -> bool {
    exit_on_destroy(remaining_webview_windows)
        && !quit_guard_for_pending_sends(in_flight_sends).should_prevent_quit()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_window_closes_freely_when_no_popout_needs_the_inbox() {
        assert!(!prevent_close_and_minimize("main", false));
        assert!(prevent_close_and_minimize("main", true));
    }

    #[test]
    fn popouts_close_freely_even_while_others_remain() {
        for label in ["thread-1", "compose-2", "reply-3"] {
            assert!(!prevent_close_and_minimize(label, true));
        }
    }

    #[test]
    fn exit_only_when_the_last_window_is_gone() {
        assert!(exit_on_destroy(0));
        assert!(!exit_on_destroy(1));
        assert!(!exit_on_destroy(4));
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
        assert!(can_exit_on_destroy(0, 0));
        assert!(!can_exit_on_destroy(1, 0));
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

        assert!(!can_exit_on_destroy(0, 1));
        assert!(!can_exit_on_destroy(0, 2));
    }
}