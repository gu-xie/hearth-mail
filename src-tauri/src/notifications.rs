//! Local macOS Notification Center alerts (HEA-4 / GitHub #32).
//!
//! 100% local delivery via macOS `UNUserNotificationCenter` (zero cloud push relays,
//! zero external hosts). All selection, deduplication, Needs Reply ranking, burst
//! coalescing, quiet hours gating, and permission-prompt decisions live in pure,
//! unit-tested functions.
//!
//! Privacy invariant: never log email subjects, senders, snippets, or addresses.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use chrono::{DateTime, Duration as ChronoDuration, NaiveTime, Utc};
use hearth_core::{
    is_spam_category_ref, Database, NotificationsConfig, NEEDS_REPLY_CATEGORY_ID,
    NEEDS_REPLY_CATEGORY_SLUG,
};
use tauri::AppHandle;
#[cfg(target_os = "macos")]
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
use crate::events::{NotificationOpenThreadEvent, EVENT_NOTIFICATION_OPEN_THREAD};
use crate::sync_scheduler::should_notify_for_thread;

/// `app_metadata` key recording the UTC timestamp when notification tracking was first initialized.
pub const METADATA_NOTIFICATIONS_BASELINE_AT: &str = "notifications_baseline_at";
/// `app_metadata` key recording whether we have already prompted macOS for notification permission.
pub const METADATA_NOTIFICATIONS_PERMISSION_PROMPTED: &str = "notifications_permission_prompted";

/// Clock-skew grace window applied to the install/launch baseline timestamp so newly
/// arrived messages whose `Date` header is slightly behind the local clock are not dropped.
pub const BASELINE_CLOCK_SKEW_GRACE: ChronoDuration = ChronoDuration::minutes(5);

/// Maximum number of individual notifications delivered for a single sync batch before
/// coalescing a burst into a single summary notification (with Needs Reply surfaced first).
pub const MAX_INDIVIDUAL_NOTIFICATIONS_PER_SYNC: usize = 3;

const MAX_SUBJECT_CHARS: usize = 100;
const MAX_SNIPPET_CHARS: usize = 160;
const MAX_SUMMARY_EXTRA_LINES: usize = 2;

/// Snapshot of a newly arrived message considered for local notification delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationCandidate {
    pub message_id: String,
    pub thread_id: String,
    pub account_id: String,
    pub sender_name: Option<String>,
    pub sender_email: String,
    pub subject: String,
    pub snippet: String,
    pub sent_at: DateTime<Utc>,
    pub is_unread: bool,
    pub is_draft: bool,
    pub message_label_ids: Vec<String>,
    pub thread_label_ids: Vec<String>,
    pub thread_is_trashed: bool,
    pub thread_is_archived: bool,
    pub category_id: Option<String>,
    pub sub_category_id: Option<String>,
    pub needs_reply: bool,
}

/// Inputs to the pure notification planner for one account sync batch.
#[derive(Debug, Clone)]
pub struct NotificationPlanContext<'a> {
    pub config: &'a NotificationsConfig,
    /// Email address of the synced account (used to exclude self-sent outbound messages).
    pub account_email: &'a str,
    /// Message IDs already seen/considered prior to this sync (dedupe across resyncs & relaunches).
    pub already_seen_message_ids: &'a HashSet<String>,
    /// Optional install/launch baseline timestamp; messages older than
    /// `baseline_at - BASELINE_CLOCK_SKEW_GRACE` are treated as historical and skipped.
    pub baseline_at: Option<DateTime<Utc>>,
    /// Local wall-clock time used for quiet-hours evaluation.
    pub now_local: NaiveTime,
    /// True when the account had no prior sync cursor (initial sync establishes baseline only).
    pub is_initial_sync: bool,
}

/// A local macOS Notification Center alert ready for delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalNotification {
    pub identifier: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub body: String,
    pub thread_id: Option<String>,
    pub account_id: Option<String>,
    pub is_needs_reply: bool,
    pub is_summary: bool,
    pub message_ids: Vec<String>,
}

/// Pure output of planning notifications for a sync batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationPlan {
    /// Unique newly seen message IDs to persist in `notification_seen_messages` so they
    /// are never re-notified on a subsequent resync or relaunch.
    pub considered_message_ids: Vec<String>,
    /// Subset of `considered_message_ids` included in `alerts`.
    pub notified_message_ids: Vec<String>,
    /// Ordered local notifications to deliver (Needs Reply ranked first).
    pub alerts: Vec<LocalNotification>,
}

/// Returns `true` when `category_id` refers to the built-in `Needs Reply` category
/// (`cat-needs-reply` or `needs-reply`). Reads existing category assignments only.
pub fn is_needs_reply_category(category_id: Option<&str>) -> bool {
    let Some(raw) = category_id else {
        return false;
    };
    let norm = raw.trim().to_ascii_lowercase();
    norm == NEEDS_REPLY_CATEGORY_ID || norm == NEEDS_REPLY_CATEGORY_SLUG
}

/// Returns `true` when a notification candidate is flagged `needs_reply` (cross-category flag
/// or legacy `cat-needs-reply` category).
pub fn is_needs_reply_candidate(candidate: &NotificationCandidate) -> bool {
    candidate.needs_reply || is_needs_reply_category(candidate.category_id.as_deref())
}

/// Pure permission prompt decision: ask at most once (never in a loop), only when
/// desktop notifications are enabled, not in demo mode, and running as a real macOS `.app` bundle.
pub fn should_request_notification_permission(
    notifications_enabled: bool,
    already_prompted: bool,
    demo_mode: bool,
    is_bundled_app: bool,
) -> bool {
    notifications_enabled && !already_prompted && !demo_mode && is_bundled_app
}

fn has_label_ci(labels: &[String], expected: &str) -> bool {
    labels
        .iter()
        .any(|l| l.trim().eq_ignore_ascii_case(expected))
}

fn normalize_email(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_ascii_lowercase()
}

fn emails_match(a: &str, b: &str) -> bool {
    let na = normalize_email(a);
    let nb = normalize_email(b);
    !na.is_empty() && !nb.is_empty() && na == nb
}

/// Pure inbound eligibility check: excludes drafts, Sent/self-sent mail, spam, trash,
/// archived/non-inbox mail, already-read mail, and messages predating the install/launch baseline.
pub fn is_eligible_inbound_candidate(
    candidate: &NotificationCandidate,
    account_email: &str,
    baseline_at: Option<DateTime<Utc>>,
) -> bool {
    if candidate.is_draft || has_label_ci(&candidate.message_label_ids, "DRAFT") {
        return false;
    }
    if has_label_ci(&candidate.message_label_ids, "SENT") {
        return false;
    }
    if emails_match(&candidate.sender_email, account_email) {
        return false;
    }
    if candidate.thread_is_trashed
        || has_label_ci(&candidate.message_label_ids, "TRASH")
        || has_label_ci(&candidate.thread_label_ids, "TRASH")
    {
        return false;
    }
    if has_label_ci(&candidate.message_label_ids, "SPAM")
        || has_label_ci(&candidate.thread_label_ids, "SPAM")
        || candidate
            .category_id
            .as_deref()
            .is_some_and(is_spam_category_ref)
    {
        return false;
    }
    if candidate.thread_is_archived {
        return false;
    }
    if !candidate.is_unread {
        return false;
    }
    if let Some(baseline) = baseline_at {
        if candidate.sent_at < baseline - BASELINE_CLOCK_SKEW_GRACE {
            return false;
        }
    }
    true
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        let trimmed = collected.trim_end();
        format!("{trimmed}…")
    } else {
        collected
    }
}

fn format_sender(candidate: &NotificationCandidate) -> String {
    if let Some(name) = candidate
        .sender_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return truncate_chars(name, 60);
    }
    let email = candidate.sender_email.trim();
    if !email.is_empty() {
        return truncate_chars(email, 60);
    }
    "New Mail".to_string()
}

fn format_subject(candidate: &NotificationCandidate) -> Option<String> {
    let trimmed = candidate.subject.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(truncate_chars(trimmed, MAX_SUBJECT_CHARS))
    }
}

fn format_body(candidate: &NotificationCandidate) -> String {
    let snippet = candidate.snippet.trim();
    if !snippet.is_empty() {
        return truncate_chars(snippet, MAX_SNIPPET_CHARS);
    }
    if let Some(subject) = format_subject(candidate) {
        return subject;
    }
    "New message".to_string()
}

fn format_summary_line(candidate: &NotificationCandidate, is_needs_reply: bool) -> String {
    let sender = format_sender(candidate);
    let subject = format_subject(candidate).unwrap_or_else(|| "New message".to_string());
    if is_needs_reply {
        format!("Needs Reply: {sender} — {subject}")
    } else {
        format!("{sender} — {subject}")
    }
}

struct ThreadAlertGroup<'a> {
    lead: &'a NotificationCandidate,
    message_ids: Vec<String>,
}

/// Pure notification planner for a sync batch:
/// 1. Deduplicates against `already_seen_message_ids` and within the current batch.
/// 2. Records all newly considered message IDs (even on initial sync or quiet hours) so
///    nothing is ever re-notified on resync or relaunch.
/// 3. Filters out drafts, Sent/self-sent, spam/trash, archived, read, and pre-baseline messages.
/// 4. Applies `should_notify_for_message` (enabled, account, category, quiet hours).
/// 5. Collapses multiple new messages in the same thread within one sync batch to the latest.
/// 6. Ranks `Needs Reply` threads first (then newest first within each tier).
/// 7. Emits individual alerts up to `MAX_INDIVIDUAL_NOTIFICATIONS_PER_SYNC`, or coalesces
///    larger bursts into one summary alert with `Needs Reply` surfaced first.
pub fn plan_notifications(
    candidates: &[NotificationCandidate],
    ctx: &NotificationPlanContext<'_>,
) -> NotificationPlan {
    let mut seen_in_batch: HashSet<&str> = HashSet::new();
    let mut considered_message_ids: Vec<String> = Vec::new();
    let mut fresh_candidates: Vec<&NotificationCandidate> = Vec::new();

    for candidate in candidates {
        let msg_id = candidate.message_id.trim();
        if msg_id.is_empty() {
            continue;
        }
        if !seen_in_batch.insert(msg_id) {
            continue;
        }
        if ctx.already_seen_message_ids.contains(msg_id) {
            continue;
        }
        considered_message_ids.push(msg_id.to_string());
        fresh_candidates.push(candidate);
    }

    if ctx.is_initial_sync || fresh_candidates.is_empty() {
        return NotificationPlan {
            considered_message_ids,
            notified_message_ids: Vec::new(),
            alerts: Vec::new(),
        };
    }

    let mut by_thread: HashMap<&str, ThreadAlertGroup<'_>> = HashMap::new();
    let mut notified_message_ids: Vec<String> = Vec::new();

    for candidate in fresh_candidates {
        if !is_eligible_inbound_candidate(candidate, ctx.account_email, ctx.baseline_at) {
            continue;
        }
        if !should_notify_for_thread(
            ctx.config,
            &candidate.account_id,
            candidate.category_id.as_deref(),
            candidate.sub_category_id.as_deref(),
            candidate.needs_reply,
            ctx.now_local,
        ) {
            continue;
        }

        notified_message_ids.push(candidate.message_id.clone());
        let entry = by_thread
            .entry(candidate.thread_id.as_str())
            .or_insert_with(|| ThreadAlertGroup {
                lead: candidate,
                message_ids: Vec::new(),
            });
        entry.message_ids.push(candidate.message_id.clone());
        if candidate.sent_at > entry.lead.sent_at
            || (candidate.sent_at == entry.lead.sent_at
                && candidate.message_id > entry.lead.message_id)
        {
            entry.lead = candidate;
        }
    }

    if by_thread.is_empty() {
        return NotificationPlan {
            considered_message_ids,
            notified_message_ids,
            alerts: Vec::new(),
        };
    }

    let mut groups: Vec<ThreadAlertGroup<'_>> = by_thread.into_values().collect();
    groups.sort_by(|a, b| {
        let a_nr = is_needs_reply_candidate(a.lead);
        let b_nr = is_needs_reply_candidate(b.lead);
        b_nr.cmp(&a_nr)
            .then_with(|| b.lead.sent_at.cmp(&a.lead.sent_at))
            .then_with(|| a.lead.message_id.cmp(&b.lead.message_id))
    });

    let alerts = if groups.len() <= MAX_INDIVIDUAL_NOTIFICATIONS_PER_SYNC {
        groups
            .into_iter()
            .map(|group| {
                let is_nr = is_needs_reply_candidate(group.lead);
                let subtitle = match (is_nr, format_subject(group.lead)) {
                    (true, Some(subj)) => Some(format!("Needs Reply · {subj}")),
                    (true, None) => Some("Needs Reply".to_string()),
                    (false, subj) => subj,
                };
                LocalNotification {
                    identifier: format!("hearth-msg-{}", group.lead.message_id),
                    title: format_sender(group.lead),
                    subtitle,
                    body: format_body(group.lead),
                    thread_id: Some(group.lead.thread_id.clone()),
                    account_id: Some(group.lead.account_id.clone()),
                    is_needs_reply: is_nr,
                    is_summary: false,
                    message_ids: group.message_ids,
                }
            })
            .collect()
    } else {
        let total = groups.len();
        let needs_reply_count = groups
            .iter()
            .filter(|g| is_needs_reply_candidate(g.lead))
            .count();
        let lead = groups[0].lead;
        let lead_is_nr = is_needs_reply_candidate(lead);

        let title = if needs_reply_count > 0 && needs_reply_count == total {
            format!("{total} messages need a reply")
        } else if needs_reply_count > 0 {
            format!("{needs_reply_count} Needs Reply · {total} new messages")
        } else {
            format!("{total} new messages")
        };

        let subtitle = Some(format_summary_line(lead, lead_is_nr));

        let mut body_lines: Vec<String> = Vec::new();
        for group in groups.iter().skip(1).take(MAX_SUMMARY_EXTRA_LINES) {
            let is_nr = is_needs_reply_candidate(group.lead);
            body_lines.push(format_summary_line(group.lead, is_nr));
        }
        let shown_count = 1 + groups.iter().skip(1).take(MAX_SUMMARY_EXTRA_LINES).count();
        if total > shown_count {
            let remaining = total - shown_count;
            body_lines.push(format!("+{remaining} more"));
        }

        let all_message_ids = groups.into_iter().flat_map(|g| g.message_ids).collect();

        vec![LocalNotification {
            identifier: format!("hearth-burst-{}", lead.message_id),
            title,
            subtitle,
            body: body_lines.join("\n"),
            thread_id: Some(lead.thread_id.clone()),
            account_id: Some(lead.account_id.clone()),
            is_needs_reply: needs_reply_count > 0,
            is_summary: true,
            message_ids: all_message_ids,
        }]
    };

    NotificationPlan {
        considered_message_ids,
        notified_message_ids,
        alerts,
    }
}

// ---------------------------------------------------------------------------
// Native macOS UNUserNotificationCenter bridge (zero network hosts)
// ---------------------------------------------------------------------------

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
mod macos_ffi {
    use std::ffi::c_char;

    pub type ClickCallback = extern "C" fn(*const c_char, *const c_char);

    extern "C" {
        pub fn hearth_macos_notifications_is_bundled() -> bool;
        pub fn hearth_macos_notifications_install_delegate(callback: ClickCallback) -> bool;
        pub fn hearth_macos_notifications_request_permission_if_not_determined() -> bool;
        pub fn hearth_macos_notifications_deliver(
            identifier: *const c_char,
            title: *const c_char,
            subtitle: *const c_char,
            body: *const c_char,
            thread_id: *const c_char,
            account_id: *const c_char,
        ) -> bool;
    }
}

#[cfg(target_os = "macos")]
extern "C" fn on_macos_notification_clicked(
    thread_id: *const std::ffi::c_char,
    account_id: *const std::ffi::c_char,
) {
    let thread_id = if thread_id.is_null() {
        String::new()
    } else {
        unsafe { std::ffi::CStr::from_ptr(thread_id) }
            .to_string_lossy()
            .into_owned()
    };
    let account_id = if account_id.is_null() {
        None
    } else {
        let raw = unsafe { std::ffi::CStr::from_ptr(account_id) }
            .to_string_lossy()
            .into_owned();
        if raw.trim().is_empty() {
            None
        } else {
            Some(raw)
        }
    };

    if let Some(app) = APP_HANDLE.get() {
        bring_main_window_to_front_and_open_thread(app, &thread_id, account_id);
    }
}

#[cfg(target_os = "macos")]
fn bring_main_window_to_front_and_open_thread(
    app: &AppHandle,
    thread_id: &str,
    account_id: Option<String>,
) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    let trimmed_thread = thread_id.trim();
    if !trimmed_thread.is_empty() {
        let payload = NotificationOpenThreadEvent {
            thread_id: trimmed_thread.to_string(),
            account_id,
        };
        let _ = app.emit_to("main", EVENT_NOTIFICATION_OPEN_THREAD, payload);
    }
}

/// Returns `true` when running inside a macOS `.app` bundle with a valid bundle identifier.
pub fn is_bundled_app() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { macos_ffi::hearth_macos_notifications_is_bundled() }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Installs the macOS `UNUserNotificationCenterDelegate` so clicking a notification
/// brings Hearth Mail to the front and opens that thread. Safe no-op outside `.app` bundles.
pub fn install_notification_delegate(app: AppHandle) -> bool {
    let _ = APP_HANDLE.set(app);
    #[cfg(target_os = "macos")]
    {
        unsafe {
            macos_ffi::hearth_macos_notifications_install_delegate(on_macos_notification_clicked)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Requests macOS Notification Center permission at most once (only when enabled, not in demo mode,
/// running in a real `.app` bundle, not previously prompted, and OS status is `NotDetermined`).
pub fn request_permission_if_needed(
    db: &Database,
    notifications_enabled: bool,
    demo_mode: bool,
) -> bool {
    let already_prompted = db
        .get_metadata(METADATA_NOTIFICATIONS_PERMISSION_PROMPTED)
        .ok()
        .flatten()
        .as_deref()
        == Some("1");
    let bundled = is_bundled_app();

    if !should_request_notification_permission(
        notifications_enabled,
        already_prompted,
        demo_mode,
        bundled,
    ) {
        return false;
    }

    #[cfg(target_os = "macos")]
    let requested =
        unsafe { macos_ffi::hearth_macos_notifications_request_permission_if_not_determined() };
    #[cfg(not(target_os = "macos"))]
    let requested = false;

    if requested {
        let _ = db.set_metadata(METADATA_NOTIFICATIONS_PERMISSION_PROMPTED, "1");
    }
    requested
}

#[cfg(target_os = "macos")]
fn to_c_string_sanitized(value: &str) -> std::ffi::CString {
    let cleaned = value.replace('\0', " ");
    std::ffi::CString::new(cleaned).unwrap_or_else(|_| std::ffi::CString::new("").unwrap())
}

/// Formats a `LocalNotification`'s body text for platforms without a separate subtitle field
/// (such as Windows toast notifications), combining subtitle and body cleanly.
pub fn format_windows_toast_body(notification: &LocalNotification) -> String {
    match notification
        .subtitle
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(subtitle) => {
            let body = notification.body.trim();
            if body.is_empty() || body == subtitle {
                subtitle.to_string()
            } else {
                format!("{subtitle}\n{body}")
            }
        }
        None => notification.body.clone(),
    }
}

/// Delivers one local alert via macOS `UNUserNotificationCenter` or Windows toast notifications
/// (`tauri-plugin-notification`). Safe no-op in unbundled test processes.
/// Never logs subjects, senders, snippets, or addresses.
pub fn deliver_local_notification(notification: &LocalNotification) -> bool {
    #[cfg(target_os = "macos")]
    {
        let c_id = to_c_string_sanitized(&notification.identifier);
        let c_title = to_c_string_sanitized(&notification.title);
        let c_subtitle =
            to_c_string_sanitized(notification.subtitle.as_deref().unwrap_or_default());
        let c_body = to_c_string_sanitized(&notification.body);
        let c_thread = to_c_string_sanitized(notification.thread_id.as_deref().unwrap_or_default());
        let c_account =
            to_c_string_sanitized(notification.account_id.as_deref().unwrap_or_default());

        unsafe {
            macos_ffi::hearth_macos_notifications_deliver(
                c_id.as_ptr(),
                c_title.as_ptr(),
                c_subtitle.as_ptr(),
                c_body.as_ptr(),
                c_thread.as_ptr(),
                c_account.as_ptr(),
            )
        }
    }
    #[cfg(target_os = "windows")]
    {
        use tauri_plugin_notification::NotificationExt;

        let Some(app) = APP_HANDLE.get() else {
            return false;
        };
        let body = format_windows_toast_body(notification);
        app.notification()
            .builder()
            .title(notification.title.as_str())
            .body(body)
            .show()
            .is_ok()
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = notification;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use hearth_core::{QuietHoursConfig, SPAM_CATEGORY_ID};

    fn dt(hour: u32, min: u32, sec: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 6, 15, hour, min, sec)
            .single()
            .expect("valid utc datetime")
    }

    fn local_time(h: u32, m: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(h, m, 0).expect("valid local time")
    }

    fn base_candidate(
        msg_id: &str,
        thread_id: &str,
        category_id: Option<&str>,
        sent_at: DateTime<Utc>,
    ) -> NotificationCandidate {
        NotificationCandidate {
            message_id: msg_id.to_string(),
            thread_id: thread_id.to_string(),
            account_id: "acc-work".to_string(),
            sender_name: Some("Alex Rivera".to_string()),
            sender_email: "alex@example.com".to_string(),
            subject: format!("Subject for {msg_id}"),
            snippet: format!("Preview text for {msg_id}"),
            sent_at,
            is_unread: true,
            is_draft: false,
            message_label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
            thread_label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
            thread_is_trashed: false,
            thread_is_archived: false,
            category_id: category_id.map(ToString::to_string),
            sub_category_id: None,
            needs_reply: is_needs_reply_category(category_id),
        }
    }

    fn allow_all_config() -> NotificationsConfig {
        NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec![],
            quiet_hours: QuietHoursConfig::default(),
        }
    }

    #[test]
    fn excludes_drafts_sent_self_spam_trash_archived_read_and_pre_baseline() {
        let baseline = dt(12, 0, 0);
        let cfg = allow_all_config();
        let seen = HashSet::new();

        let mut draft = base_candidate("m-draft", "t-draft", Some("cat-needs-reply"), dt(12, 1, 0));
        draft.is_draft = true;

        let mut draft_lbl = base_candidate(
            "m-draft-lbl",
            "t-draft-lbl",
            Some("cat-needs-reply"),
            dt(12, 1, 1),
        );
        draft_lbl.message_label_ids.push("DRAFT".to_string());

        let mut sent_lbl =
            base_candidate("m-sent", "t-sent", Some("cat-needs-reply"), dt(12, 1, 2));
        sent_lbl.message_label_ids.push("SENT".to_string());

        let mut self_sent =
            base_candidate("m-self", "t-self", Some("cat-needs-reply"), dt(12, 1, 3));
        self_sent.sender_email = "ME@EXAMPLE.COM".to_string();

        let mut spam_cat = base_candidate(
            "m-spam-cat",
            "t-spam-cat",
            Some(SPAM_CATEGORY_ID),
            dt(12, 1, 4),
        );
        spam_cat.subject = "Spammy".to_string();

        let mut spam_lbl = base_candidate(
            "m-spam-lbl",
            "t-spam-lbl",
            Some("cat-needs-reply"),
            dt(12, 1, 5),
        );
        spam_lbl.thread_label_ids.push("SPAM".to_string());

        let mut trashed =
            base_candidate("m-trash", "t-trash", Some("cat-needs-reply"), dt(12, 1, 6));
        trashed.thread_is_trashed = true;

        let mut trash_lbl = base_candidate(
            "m-trash-lbl",
            "t-trash-lbl",
            Some("cat-needs-reply"),
            dt(12, 1, 7),
        );
        trash_lbl.message_label_ids.push("TRASH".to_string());

        let mut archived =
            base_candidate("m-arch", "t-arch", Some("cat-needs-reply"), dt(12, 1, 8));
        archived.thread_is_archived = true;

        let mut read_msg =
            base_candidate("m-read", "t-read", Some("cat-needs-reply"), dt(12, 1, 9));
        read_msg.is_unread = false;

        let old_msg = base_candidate("m-old", "t-old", Some("cat-needs-reply"), dt(11, 50, 0));

        // Within 5-minute clock skew grace window -> eligible
        let skew_ok = base_candidate("m-skew", "t-skew", Some("cat-needs-reply"), dt(11, 57, 0));

        let valid = base_candidate("m-ok", "t-ok", Some("cat-needs-reply"), dt(12, 2, 0));

        let candidates = vec![
            draft, draft_lbl, sent_lbl, self_sent, spam_cat, spam_lbl, trashed, trash_lbl,
            archived, read_msg, old_msg, skew_ok, valid,
        ];

        let plan = plan_notifications(
            &candidates,
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(baseline),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );

        // Every message is recorded as considered so none are re-evaluated later.
        assert_eq!(plan.considered_message_ids.len(), candidates.len());
        assert_eq!(plan.notified_message_ids, vec!["m-skew", "m-ok"]);
        assert_eq!(plan.alerts.len(), 2);
        // Newest first within Needs Reply.
        assert_eq!(plan.alerts[0].thread_id.as_deref(), Some("t-ok"));
        assert_eq!(plan.alerts[1].thread_id.as_deref(), Some("t-skew"));
    }

    #[test]
    fn initial_sync_establishes_baseline_without_firing_notifications() {
        let cfg = allow_all_config();
        let seen = HashSet::new();
        let candidates = vec![
            base_candidate("m-1", "t-1", Some("cat-needs-reply"), dt(12, 1, 0)),
            base_candidate("m-2", "t-2", Some("cat-receipts"), dt(12, 2, 0)),
        ];

        let plan = plan_notifications(
            &candidates,
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: true,
            },
        );

        assert_eq!(plan.considered_message_ids, vec!["m-1", "m-2"]);
        assert!(plan.notified_message_ids.is_empty());
        assert!(plan.alerts.is_empty());
    }

    #[test]
    fn deduplicates_previously_seen_in_batch_duplicates_and_same_thread_bursts() {
        let cfg = allow_all_config();
        let mut seen = HashSet::new();
        seen.insert("m-already-seen".to_string());

        let m_seen = base_candidate(
            "m-already-seen",
            "t-0",
            Some("cat-needs-reply"),
            dt(12, 5, 0),
        );
        let m_a1 = base_candidate("m-a1", "t-a", Some("cat-needs-reply"), dt(12, 1, 0));
        let m_a1_dup = base_candidate("m-a1", "t-a", Some("cat-needs-reply"), dt(12, 1, 0));
        let m_a2 = base_candidate("m-a2", "t-a", Some("cat-needs-reply"), dt(12, 3, 0));

        let plan = plan_notifications(
            &[m_seen, m_a1, m_a1_dup, m_a2],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );

        assert_eq!(plan.considered_message_ids, vec!["m-a1", "m-a2"]);
        assert_eq!(plan.notified_message_ids, vec!["m-a1", "m-a2"]);
        // Collapsed into one alert for thread t-a using the newest message m-a2.
        assert_eq!(plan.alerts.len(), 1);
        assert_eq!(plan.alerts[0].identifier, "hearth-msg-m-a2");
        assert_eq!(plan.alerts[0].thread_id.as_deref(), Some("t-a"));
        assert_eq!(plan.alerts[0].message_ids, vec!["m-a1", "m-a2"]);
    }

    #[test]
    fn ranks_needs_reply_first_for_individual_alerts() {
        let cfg = allow_all_config();
        let seen = HashSet::new();

        // Newer non-Needs-Reply messages arrive AFTER an older Needs Reply message.
        let receipt = base_candidate("m-receipt", "t-receipt", Some("cat-receipts"), dt(12, 9, 0));
        let security = base_candidate(
            "m-security",
            "t-security",
            Some("cat-security"),
            dt(12, 8, 0),
        );
        let needs_reply =
            base_candidate("m-reply", "t-reply", Some("cat-needs-reply"), dt(12, 1, 0));

        let plan = plan_notifications(
            &[receipt, security, needs_reply],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );

        assert_eq!(plan.alerts.len(), 3);
        assert!(!plan.alerts[0].is_summary);
        // Needs Reply comes FIRST despite older timestamp.
        assert_eq!(plan.alerts[0].thread_id.as_deref(), Some("t-reply"));
        assert!(plan.alerts[0].is_needs_reply);
        assert!(plan.alerts[0]
            .subtitle
            .as_deref()
            .unwrap_or("")
            .starts_with("Needs Reply"));
        // Remaining alerts ordered newest first.
        assert_eq!(plan.alerts[1].thread_id.as_deref(), Some("t-receipt"));
        assert!(!plan.alerts[1].is_needs_reply);
        assert_eq!(plan.alerts[2].thread_id.as_deref(), Some("t-security"));
        assert!(!plan.alerts[2].is_needs_reply);
    }

    #[test]
    fn coalesces_burst_into_summary_with_needs_reply_surfaced_first() {
        let cfg = allow_all_config();
        let seen = HashSet::new();

        let mut c1 = base_candidate("m-1", "t-1", Some("cat-receipts"), dt(12, 10, 0));
        c1.sender_name = Some("Billing Bot".to_string());
        c1.subject = "Your receipt".to_string();

        let mut c2 = base_candidate("m-2", "t-2", Some("cat-shipping"), dt(12, 9, 0));
        c2.sender_name = Some("Parcel Service".to_string());
        c2.subject = "Package shipped".to_string();

        let mut c3 = base_candidate("m-3", "t-3", Some("cat-needs-reply"), dt(12, 2, 0));
        c3.sender_name = Some("Jordan Lee".to_string());
        c3.subject = "Can you review the draft?".to_string();

        let mut c4 = base_candidate("m-4", "t-4", Some("cat-needs-reply"), dt(12, 5, 0));
        c4.sender_name = Some("Sam Patel".to_string());
        c4.subject = "Lunch tomorrow?".to_string();

        let mut c5 = base_candidate("m-5", "t-5", Some("cat-notifications"), dt(12, 11, 0));
        c5.sender_name = Some("Build Bot".to_string());
        c5.subject = "Nightly check passed".to_string();

        let plan = plan_notifications(
            &[c1, c2, c3, c4, c5],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );

        assert_eq!(plan.alerts.len(), 1);
        let summary = &plan.alerts[0];
        assert!(summary.is_summary);
        assert!(summary.is_needs_reply);
        assert_eq!(summary.title, "2 Needs Reply · 5 new messages");
        // Clicking the burst summary opens the newest Needs Reply thread (t-4).
        assert_eq!(summary.thread_id.as_deref(), Some("t-4"));
        assert!(summary
            .subtitle
            .as_deref()
            .unwrap_or("")
            .contains("Needs Reply: Sam Patel — Lunch tomorrow?"));
        // Second Needs Reply (Jordan Lee) surfaces first in body, followed by newest non-NR and +2 more.
        let lines: Vec<&str> = summary.body.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("Needs Reply: Jordan Lee"));
        assert!(lines[1].contains("Build Bot"));
        assert_eq!(lines[2], "+2 more");
    }

    #[test]
    fn respects_quiet_hours_account_and_category_filters_while_marking_considered() {
        let cfg = NotificationsConfig {
            enabled: true,
            accounts: vec!["acc-work".to_string()],
            categories: vec!["needs-reply".to_string()],
            quiet_hours: QuietHoursConfig {
                enabled: true,
                start: "22:00".to_string(),
                end: "08:00".to_string(),
            },
        };
        let seen = HashSet::new();

        let nr = base_candidate("m-nr", "t-nr", Some("cat-needs-reply"), dt(12, 2, 0));
        let rcpt = base_candidate("m-rcpt", "t-rcpt", Some("cat-receipts"), dt(12, 3, 0));
        let mut other_acc =
            base_candidate("m-other", "t-other", Some("cat-needs-reply"), dt(12, 4, 0));
        other_acc.account_id = "acc-personal".to_string();

        // During cross-midnight quiet hours (23:30) -> suppressed, still marked considered.
        let quiet_plan = plan_notifications(
            &[nr.clone(), rcpt.clone(), other_acc.clone()],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(23, 30),
                is_initial_sync: false,
            },
        );
        assert_eq!(quiet_plan.considered_message_ids.len(), 3);
        assert!(quiet_plan.alerts.is_empty());

        // Outside quiet hours (09:00) -> only acc-work + needs-reply passes.
        let daytime_plan = plan_notifications(
            &[nr, rcpt, other_acc],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(9, 0),
                is_initial_sync: false,
            },
        );
        assert_eq!(daytime_plan.alerts.len(), 1);
        assert_eq!(daytime_plan.alerts[0].thread_id.as_deref(), Some("t-nr"));
    }

    #[test]
    fn cross_category_needs_reply_flag_and_updates_sub_label_filters_work() {
        let cfg = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["needs-reply".to_string(), "security".to_string()],
            quiet_hours: QuietHoursConfig::default(),
        };
        let seen = HashSet::new();

        // Thread in Updates > Notifications with needs_reply = true -> notifies AND ranked first!
        let mut updates_nr =
            base_candidate("m-unr", "t-unr", Some("cat-updates"), dt(12, 1, 0));
        updates_nr.sub_category_id = Some("cat-notifications".to_string());
        updates_nr.needs_reply = true;

        // Thread in Updates > Security with needs_reply = false -> notifies via `security` sub-label.
        let mut sec = base_candidate("m-sec", "t-sec", Some("cat-updates"), dt(12, 5, 0));
        sec.sub_category_id = Some("cat-security".to_string());
        sec.needs_reply = false;

        // Thread in Updates > Receipts with needs_reply = false -> filtered out.
        let mut rcpt = base_candidate("m-rcpt", "t-rcpt", Some("cat-updates"), dt(12, 6, 0));
        rcpt.sub_category_id = Some("cat-receipts".to_string());
        rcpt.needs_reply = false;

        let plan = plan_notifications(
            &[sec, rcpt, updates_nr],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );

        assert_eq!(plan.alerts.len(), 2);
        assert_eq!(plan.alerts[0].thread_id.as_deref(), Some("t-unr"));
        assert!(plan.alerts[0].is_needs_reply);
        assert_eq!(plan.alerts[1].thread_id.as_deref(), Some("t-sec"));
        assert!(!plan.alerts[1].is_needs_reply);
    }

    #[test]
    fn permission_prompt_gate_never_loops() {
        assert!(should_request_notification_permission(
            true, false, false, true
        ));
        assert!(!should_request_notification_permission(
            false, false, false, true
        ));
        assert!(!should_request_notification_permission(
            true, true, false, true
        ));
        assert!(!should_request_notification_permission(
            true, false, true, true
        ));
        assert!(!should_request_notification_permission(
            true, false, false, false
        ));
    }

    #[test]
    fn unbundled_test_process_safely_noops_macos_bridge() {
        assert!(!is_bundled_app());
        let alert = LocalNotification {
            identifier: "hearth-msg-test".to_string(),
            title: "Alex Rivera".to_string(),
            subtitle: Some("Needs Reply · Hello".to_string()),
            body: "Checking in on the schedule".to_string(),
            thread_id: Some("t-1".to_string()),
            account_id: Some("acc-work".to_string()),
            is_needs_reply: true,
            is_summary: false,
            message_ids: vec!["m-1".to_string()],
        };
        assert!(!deliver_local_notification(&alert));
    }

    #[test]
    fn windows_toast_body_combines_subtitle_and_body_cleanly() {
        let mut alert = LocalNotification {
            identifier: "hearth-msg-1".to_string(),
            title: "Alex Rivera".to_string(),
            subtitle: Some("Needs Reply · Schedule".to_string()),
            body: "Checking in on the schedule".to_string(),
            thread_id: Some("t-1".to_string()),
            account_id: Some("acc-work".to_string()),
            is_needs_reply: true,
            is_summary: false,
            message_ids: vec!["m-1".to_string()],
        };
        assert_eq!(
            format_windows_toast_body(&alert),
            "Needs Reply · Schedule\nChecking in on the schedule"
        );

        alert.body = "Needs Reply · Schedule".to_string();
        assert_eq!(format_windows_toast_body(&alert), "Needs Reply · Schedule");

        alert.subtitle = None;
        alert.body = "Plain snippet".to_string();
        assert_eq!(format_windows_toast_body(&alert), "Plain snippet");
    }

    #[test]
    fn sqlite_dedupe_prevents_renotify_across_resync_and_relaunch_and_upgrade() {
        use std::sync::{Arc, Mutex};

        use hearth_core::{
            Account, EmailAddress, FetchedThread, InMemorySecretStore, MailProviderKind, Message,
            Thread,
        };
        use hearth_ops::{
            OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdated,
        };

        use crate::commands::{dispatch_sync_notifications, HearthEventSink};
        use crate::events::{
            ConfigUpdatedEvent, NetworkLoggedEvent, ProviderHealthEvent, SyncProgressEvent,
        };
        use crate::state::AppState;
        use crate::storage;

        #[derive(Default)]
        struct RecordingSink {
            delivered: Mutex<Vec<LocalNotification>>,
        }
        impl OpEventSink for RecordingSink {
            fn on_thread_updated(&self, _event: OpsThreadUpdated) {}
            fn on_op_status(&self, _event: OpsStatusEvent) {}
        }
        impl HearthEventSink for RecordingSink {
            fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
            fn emit_network_logged(&self, _event: NetworkLoggedEvent) {}
            fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
            fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
            fn deliver_notification(&self, notification: LocalNotification) {
                self.delivered.lock().unwrap().push(notification);
            }
        }

        let dir =
            std::env::temp_dir().join(format!("hearth-notif-relaunch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("hearth.db");
        let cfg_path = dir.join("config.toml");

        let now = Utc::now();
        let account = Account {
            id: "acc-test".to_string(),
            provider: MailProviderKind::Gmail,
            email: "me@example.com".to_string(),
            display_name: Some("Test User".to_string()),
            avatar_url: None,
            sync_cursor: Some("cursor-1".to_string()),
            last_sync_at: Some(now),
            created_at: now - ChronoDuration::days(1),
            updated_at: now,
        };

        let make_thread = |tid: &str,
                           mid: &str,
                           sender: &str,
                           subject: &str,
                           cat: Option<&str>,
                           labels: Vec<&str>| {
            let lbls: Vec<String> = labels.into_iter().map(ToString::to_string).collect();
            FetchedThread {
                thread: Thread {
                    id: tid.to_string(),
                    account_id: account.id.clone(),
                    provider_thread_id: tid.to_string(),
                    subject: subject.to_string(),
                    snippet: format!("Snippet for {mid}"),
                    participants: vec![EmailAddress {
                        name: Some("Sender".to_string()),
                        email: sender.to_string(),
                    }],
                    category_id: cat.map(ToString::to_string),
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: is_needs_reply_category(cat),
                    needs_reply_source: None,
                    is_unread: true,
                    is_starred: false,
                    is_archived: false,
                    is_trashed: false,
                    snoozed_until: None,
                    last_message_at: now,
                    message_count: 1,
                    label_ids: lbls.clone(),
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    created_at: now,
                    updated_at: now,
                },
                messages: vec![Message {
                    id: mid.to_string(),
                    thread_id: tid.to_string(),
                    account_id: account.id.clone(),
                    provider_message_id: mid.to_string(),
                    from_addr: EmailAddress {
                        name: Some("Sender".to_string()),
                        email: sender.to_string(),
                    },
                    to_addrs: vec![EmailAddress {
                        name: None,
                        email: "me@example.com".to_string(),
                    }],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: subject.to_string(),
                    snippet: format!("Snippet for {mid}"),
                    body_text: Some("Body".to_string()),
                    body_html: None,
                    sent_at: now,
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: lbls,
                    created_at: now,
                }],
                labels: vec![],
            }
        };

        // 1. Pre-existing message stored BEFORE this version's baseline runs (simulates upgrade).
        {
            let db = Database::open_file(&db_path).unwrap();
            storage::upsert_account(&db, &account).unwrap();
            let pre_existing = make_thread(
                "thr-pre",
                "msg-pre",
                "old@example.com",
                "Already cached before upgrade",
                Some("cat-needs-reply"),
                vec!["INBOX", "UNREAD"],
            );
            storage::upsert_fetched_threads(&db, &[pre_existing], &[]).unwrap();
        }

        // 2. First launch after upgrade initializes baseline and seeds msg-pre as seen.
        let sink = RecordingSink::default();
        {
            let db = Database::open_file(&db_path).unwrap();
            let state = AppState::with_mode(
                db,
                Arc::new(InMemorySecretStore::new()),
                cfg_path.clone(),
                false,
            )
            .unwrap();
            let mut cfg = state.read_config().unwrap();
            cfg.notifications.enabled = true;
            cfg.notifications.categories = vec![];
            state.update_config(cfg).unwrap();

            // Re-upserting pre-existing message produces zero new candidates.
            let pre_again = make_thread(
                "thr-pre",
                "msg-pre",
                "old@example.com",
                "Already cached before upgrade",
                Some("cat-needs-reply"),
                vec!["INBOX", "UNREAD"],
            );
            let mut new_from_pre =
                storage::upsert_fetched_threads_with_new_messages(&state.db, &[pre_again], &[])
                    .unwrap();
            assert!(new_from_pre.is_empty());
            dispatch_sync_notifications(
                &state,
                &sink,
                &account,
                false,
                &mut new_from_pre,
                local_time(14, 0),
            );
            assert!(sink.delivered.lock().unwrap().is_empty());

            // 3. New incremental sync brings in two threads: one receipt (newer) and one
            // unclassified thread that gets classified as cat-needs-reply before dispatch.
            let receipt_ft = make_thread(
                "thr-rcpt",
                "msg-rcpt",
                "billing@example.com",
                "Receipt #101",
                Some("cat-receipts"),
                vec!["INBOX", "UNREAD"],
            );
            let mut reply_ft = make_thread(
                "thr-nr",
                "msg-nr-1",
                "alice@example.com",
                "Quick question",
                None,
                vec!["INBOX", "UNREAD"],
            );
            reply_ft.messages[0].sent_at = now - ChronoDuration::seconds(30);

            let mut fresh = storage::upsert_fetched_threads_with_new_messages(
                &state.db,
                &[receipt_ft.clone(), reply_ft.clone()],
                &[],
            )
            .unwrap();
            assert_eq!(fresh.len(), 2);

            // Simulate post-upsert classifier assigning cat-needs-reply before dispatch.
            storage::update_thread_classification_with_source(
                &state.db,
                "thr-nr",
                Some("cat-needs-reply"),
                0.95,
                "local",
                Some("rule"),
                false,
            )
            .unwrap();

            dispatch_sync_notifications(
                &state,
                &sink,
                &account,
                false,
                &mut fresh,
                local_time(14, 0),
            );

            let delivered = sink.delivered.lock().unwrap();
            assert_eq!(delivered.len(), 2);
            // Needs Reply delivered FIRST after post-classification hydration.
            assert_eq!(delivered[0].thread_id.as_deref(), Some("thr-nr"));
            assert!(delivered[0].is_needs_reply);
            assert_eq!(delivered[1].thread_id.as_deref(), Some("thr-rcpt"));
            assert!(!delivered[1].is_needs_reply);
            drop(delivered);

            // 4. Resync of the exact same messages delivers zero duplicates.
            let mut resync = storage::upsert_fetched_threads_with_new_messages(
                &state.db,
                &[receipt_ft, reply_ft],
                &[],
            )
            .unwrap();
            assert!(resync.is_empty());
            dispatch_sync_notifications(
                &state,
                &sink,
                &account,
                false,
                &mut resync,
                local_time(14, 5),
            );
            assert_eq!(sink.delivered.lock().unwrap().len(), 2);
        }

        // 5. Simulated app relaunch against the same SQLite DB file: re-syncing old messages
        // (even if deleted and re-inserted into `messages`) STILL delivers zero duplicates,
        // while a genuinely new follow-up message in thr-nr DOES notify.
        {
            let db = Database::open_file(&db_path).unwrap();
            let state = AppState::with_mode(
                db,
                Arc::new(InMemorySecretStore::new()),
                cfg_path.clone(),
                false,
            )
            .unwrap();
            let relaunch_sink = RecordingSink::default();

            // Even if thr-rcpt is deleted and re-fetched, notification_seen_messages remembers msg-rcpt.
            storage::upsert_fetched_threads(&state.db, &[], &["thr-rcpt".to_string()]).unwrap();
            let refetched_rcpt = make_thread(
                "thr-rcpt",
                "msg-rcpt",
                "billing@example.com",
                "Receipt #101",
                Some("cat-receipts"),
                vec!["INBOX", "UNREAD"],
            );
            let mut after_refetch = storage::upsert_fetched_threads_with_new_messages(
                &state.db,
                &[refetched_rcpt],
                &[],
            )
            .unwrap();
            assert!(after_refetch.is_empty());
            dispatch_sync_notifications(
                &state,
                &relaunch_sink,
                &account,
                false,
                &mut after_refetch,
                local_time(14, 10),
            );
            assert!(relaunch_sink.delivered.lock().unwrap().is_empty());

            // A brand-new follow-up message in thr-nr notifies once.
            let followup = make_thread(
                "thr-nr",
                "msg-nr-2",
                "alice@example.com",
                "Quick question",
                Some("cat-needs-reply"),
                vec!["INBOX", "UNREAD"],
            );
            let mut followup_new =
                storage::upsert_fetched_threads_with_new_messages(&state.db, &[followup], &[])
                    .unwrap();
            assert_eq!(followup_new.len(), 1);
            dispatch_sync_notifications(
                &state,
                &relaunch_sink,
                &account,
                false,
                &mut followup_new,
                local_time(14, 15),
            );
            let alerts = relaunch_sink.delivered.lock().unwrap();
            assert_eq!(alerts.len(), 1);
            assert_eq!(alerts[0].identifier, "hearth-msg-msg-nr-2");
            assert_eq!(alerts[0].thread_id.as_deref(), Some("thr-nr"));
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
