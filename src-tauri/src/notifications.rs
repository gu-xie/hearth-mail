//! Local desktop notifications for macOS (`UNUserNotificationCenter`) and Windows (WinRT toast).
//!
//! 100% local delivery (zero cloud push relays, zero external hosts). All selection,
//! deduplication, Needs Reply ranking, burst coalescing, quiet hours gating, permission-prompt
//! decisions, and Windows toast activation payload encoding/parsing live in pure, unit-tested
//! functions.
//!
//! Privacy invariant: never log email subjects, senders, snippets, or addresses.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, Duration as ChronoDuration, NaiveTime, Utc};
use hearth_core::{
    extract_verification_code, is_spam_category_ref, Database, NotificationsConfig,
    NEEDS_REPLY_CATEGORY_ID, NEEDS_REPLY_CATEGORY_SLUG,
    VERIFICATION_CODE_PHISHING_SUPPRESS_THRESHOLD,
};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::events::{
    NotificationOpenScheduledEvent, NotificationOpenThreadEvent,
    EVENT_NOTIFICATION_OPEN_SCHEDULED, EVENT_NOTIFICATION_OPEN_THREAD,
};
use crate::sync_scheduler::should_notify_for_thread_with_otp;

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
#[derive(Debug, Clone, PartialEq)]
pub struct NotificationCandidate {
    pub message_id: String,
    pub thread_id: String,
    pub account_id: String,
    pub sender_name: Option<String>,
    pub sender_email: String,
    pub subject: String,
    pub snippet: String,
    pub body_text: Option<String>,
    pub body_html: Option<String>,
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
    pub phishing_risk: Option<f64>,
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
    /// Detected authentication / verification code attached for a 1-click Copy button.
    pub verification_code: Option<String>,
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
    verification_code: Option<String>,
}

fn candidate_verification_code(candidate: &NotificationCandidate) -> Option<String> {
    if candidate
        .phishing_risk
        .is_some_and(|risk| risk >= VERIFICATION_CODE_PHISHING_SUPPRESS_THRESHOLD)
    {
        return None;
    }
    extract_verification_code(
        Some(&candidate.subject),
        candidate.body_text.as_deref(),
        candidate.body_html.as_deref(),
        Some(&candidate.snippet),
    )
    .map(|hit| hit.code)
}

fn build_individual_alert(group: ThreadAlertGroup<'_>) -> LocalNotification {
    let is_nr = is_needs_reply_candidate(group.lead);
    let subtitle = if let Some(ref code) = group.verification_code {
        Some(format!("Verification code: {code}"))
    } else {
        match (is_nr, format_subject(group.lead)) {
            (true, Some(subj)) => Some(format!("Needs Reply · {subj}")),
            (true, None) => Some("Needs Reply".to_string()),
            (false, subj) => subj,
        }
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
        verification_code: group.verification_code,
    }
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
        let otp_code = candidate_verification_code(candidate);
        if !should_notify_for_thread_with_otp(
            ctx.config,
            &candidate.account_id,
            candidate.category_id.as_deref(),
            candidate.sub_category_id.as_deref(),
            candidate.needs_reply,
            otp_code.is_some(),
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
                verification_code: otp_code.clone(),
            });
        entry.message_ids.push(candidate.message_id.clone());
        if candidate.sent_at > entry.lead.sent_at
            || (candidate.sent_at == entry.lead.sent_at
                && candidate.message_id > entry.lead.message_id)
        {
            entry.lead = candidate;
            entry.verification_code = otp_code;
        }
    }

    if by_thread.is_empty() {
        return NotificationPlan {
            considered_message_ids,
            notified_message_ids,
            alerts: Vec::new(),
        };
    }

    let (mut otp_groups, mut regular_groups): (Vec<_>, Vec<_>) = by_thread
        .into_values()
        .partition(|g| g.verification_code.is_some());

    otp_groups.sort_by(|a, b| {
        b.lead
            .sent_at
            .cmp(&a.lead.sent_at)
            .then_with(|| a.lead.message_id.cmp(&b.lead.message_id))
    });

    regular_groups.sort_by(|a, b| {
        let a_nr = is_needs_reply_candidate(a.lead);
        let b_nr = is_needs_reply_candidate(b.lead);
        b_nr.cmp(&a_nr)
            .then_with(|| b.lead.sent_at.cmp(&a.lead.sent_at))
            .then_with(|| a.lead.message_id.cmp(&b.lead.message_id))
    });

    let mut alerts: Vec<LocalNotification> = Vec::new();
    // Always surface verification-code alerts individually (up to the per-sync cap) so an
    // urgent login code is never buried inside a multi-message burst summary.
    for group in otp_groups
        .into_iter()
        .take(MAX_INDIVIDUAL_NOTIFICATIONS_PER_SYNC)
    {
        alerts.push(build_individual_alert(group));
    }

    if !regular_groups.is_empty() {
        let total_individual_budget = MAX_INDIVIDUAL_NOTIFICATIONS_PER_SYNC.saturating_sub(alerts.len());
        if regular_groups.len() <= total_individual_budget {
            for group in regular_groups {
                alerts.push(build_individual_alert(group));
            }
        } else {
            let total = regular_groups.len();
            let needs_reply_count = regular_groups
                .iter()
                .filter(|g| is_needs_reply_candidate(g.lead))
                .count();
            let lead = regular_groups[0].lead;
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
            for group in regular_groups.iter().skip(1).take(MAX_SUMMARY_EXTRA_LINES) {
                let is_nr = is_needs_reply_candidate(group.lead);
                body_lines.push(format_summary_line(group.lead, is_nr));
            }
            let shown_count = 1 + regular_groups.iter().skip(1).take(MAX_SUMMARY_EXTRA_LINES).count();
            if total > shown_count {
                let remaining = total - shown_count;
                body_lines.push(format!("+{remaining} more"));
            }

            let all_message_ids = regular_groups.into_iter().flat_map(|g| g.message_ids).collect();

            alerts.push(LocalNotification {
                identifier: format!("hearth-burst-{}", lead.message_id),
                title,
                subtitle,
                body: body_lines.join("\n"),
                thread_id: Some(lead.thread_id.clone()),
                account_id: Some(lead.account_id.clone()),
                is_needs_reply: needs_reply_count > 0,
                is_summary: true,
                message_ids: all_message_ids,
                verification_code: None,
            });
        }
    }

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
    pub type ScheduledClickCallback = extern "C" fn(*const c_char, *const c_char);

    extern "C" {
        pub fn hearth_macos_notifications_is_bundled() -> bool;
        pub fn hearth_macos_notifications_install_delegate(callback: ClickCallback) -> bool;
        pub fn hearth_macos_notifications_set_scheduled_click_callback(
            callback: ScheduledClickCallback,
        );
        pub fn hearth_macos_notifications_request_permission_if_not_determined() -> bool;
        pub fn hearth_macos_copy_text_to_clipboard(text: *const c_char) -> bool;
        pub fn hearth_macos_notifications_deliver(
            identifier: *const c_char,
            title: *const c_char,
            subtitle: *const c_char,
            body: *const c_char,
            thread_id: *const c_char,
            account_id: *const c_char,
            verification_code: *const c_char,
        ) -> bool;
        pub fn hearth_macos_notifications_deliver_scheduled(
            identifier: *const c_char,
            title: *const c_char,
            subtitle: *const c_char,
            body: *const c_char,
            queue_id: *const c_char,
            account_id: *const c_char,
            quiet: bool,
            wait_sync: bool,
        ) -> bool;
    }
}

#[cfg(target_os = "macos")]
extern "C" fn on_macos_scheduled_notification_clicked(
    queue_id: *const std::ffi::c_char,
    account_id: *const std::ffi::c_char,
) {
    let queue_id = if queue_id.is_null() {
        String::new()
    } else {
        unsafe { std::ffi::CStr::from_ptr(queue_id) }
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
        let _ = dispatch_open_scheduled(app, &queue_id, account_id);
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

/// Installs the macOS `UNUserNotificationCenterDelegate` (or arms Windows toast click
/// activation via the stored `AppHandle`) so clicking a notification brings Hearth Mail to
/// the front and opens that thread. Safe no-op outside `.app` bundles on macOS.
pub fn install_notification_delegate(app: AppHandle) -> bool {
    let _ = APP_HANDLE.set(app);
    #[cfg(target_os = "macos")]
    {
        unsafe {
            macos_ffi::hearth_macos_notifications_set_scheduled_click_callback(
                on_macos_scheduled_notification_clicked,
            );
            macos_ffi::hearth_macos_notifications_install_delegate(on_macos_notification_clicked)
        }
    }
    #[cfg(target_os = "windows")]
    {
        true
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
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

// ---------------------------------------------------------------------------
// Windows toast activation & cross-platform open-thread dispatch helpers
// ---------------------------------------------------------------------------

/// URI prefix used for single-instance Windows notification open-thread activation arguments.
pub const NOTIFICATION_OPEN_THREAD_ARG_PREFIX: &str = "hearth-notification://open-thread?";
/// URI prefix used for Windows protocol-activated scheduled-send notification deep links (AC 104).
pub const NOTIFICATION_OPEN_SCHEDULED_ARG_PREFIX: &str = "hearth-notification://open-scheduled?";
/// URI prefix used for 1-click verification code copy actions on native Windows toast buttons.
pub const NOTIFICATION_COPY_CODE_ARG_PREFIX: &str = "hearth-notification://copy-code?";
/// Maximum accepted character length for a verification code in a notification action payload.
pub const MAX_NOTIFICATION_CODE_CHARS: usize = 32;
/// Stable Hearth Mail bundle identifier used for headless Windows toast AppUserModelID resolution.
pub const HEARTH_BUNDLE_IDENTIFIER: &str = "com.hearthmail.app";
/// Maximum accepted byte length of a single notification activation argument (2 KiB).
pub const MAX_NOTIFICATION_ARG_BYTES: usize = 2048;
/// Maximum accepted character length for a single `thread_id` or `account_id` in activation payloads.
pub const MAX_NOTIFICATION_ID_CHARS: usize = 512;
/// PowerShell AppUserModelID fallback used only for unbundled Cargo dev/test runs on Windows
/// (matches `tauri_winrt_notification::Toast::POWERSHELL_APP_ID`).
pub const WINDOWS_FALLBACK_POWERSHELL_APP_ID: &str =
    "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

fn strip_control_chars_and_trim(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

fn sanitize_notification_id(raw: &str) -> Option<String> {
    let cleaned = strip_control_chars_and_trim(raw);
    if cleaned.is_empty() || cleaned.chars().count() > MAX_NOTIFICATION_ID_CHARS {
        None
    } else {
        Some(cleaned)
    }
}

fn percent_encode_component(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Builds a sanitized [`NotificationOpenThreadEvent`] payload when `thread_id` is valid.
///
/// Strips control characters and trims whitespace. Rejects empty or oversized IDs.
pub fn build_open_thread_event(
    thread_id: &str,
    account_id: Option<String>,
) -> Option<NotificationOpenThreadEvent> {
    let clean_thread_id = sanitize_notification_id(thread_id)?;
    let clean_account_id = match account_id {
        Some(raw) => {
            let cleaned = strip_control_chars_and_trim(&raw);
            if cleaned.is_empty() {
                None
            } else if cleaned.chars().count() > MAX_NOTIFICATION_ID_CHARS {
                return None;
            } else {
                Some(cleaned)
            }
        }
        None => None,
    };
    Some(NotificationOpenThreadEvent {
        thread_id: clean_thread_id,
        account_id: clean_account_id,
    })
}

/// Encodes a sanitized single-instance notification activation argument for opening a thread.
///
/// Returns `None` if `thread_id` is empty/oversized, `account_id` is oversized, or the encoded
/// argument exceeds [`MAX_NOTIFICATION_ARG_BYTES`].
pub fn encode_notification_open_thread_arg(
    thread_id: &str,
    account_id: Option<&str>,
) -> Option<String> {
    let payload = build_open_thread_event(thread_id, account_id.map(ToString::to_string))?;
    let mut encoded = format!(
        "{NOTIFICATION_OPEN_THREAD_ARG_PREFIX}thread_id={}",
        percent_encode_component(&payload.thread_id)
    );
    if let Some(ref acc) = payload.account_id {
        encoded.push_str("&account_id=");
        encoded.push_str(&percent_encode_component(acc));
    }
    if encoded.len() > MAX_NOTIFICATION_ARG_BYTES {
        return None;
    }
    Some(encoded)
}

/// Parses and sanitizes a single-instance notification activation argument
/// (`hearth-notification://open-thread?thread_id=...[&account_id=...]`).
///
/// Rejects unknown schemes/prefixes, oversized arguments, malformed percent-escapes,
/// invalid UTF-8, and missing/oversized `thread_id` values.
pub fn parse_notification_open_thread_arg(raw: &str) -> Option<NotificationOpenThreadEvent> {
    if raw.len() > MAX_NOTIFICATION_ARG_BYTES {
        return None;
    }
    let prefix_len = NOTIFICATION_OPEN_THREAD_ARG_PREFIX.len();
    let prefix = raw.as_bytes().get(..prefix_len)?;
    if !prefix.eq_ignore_ascii_case(NOTIFICATION_OPEN_THREAD_ARG_PREFIX.as_bytes()) {
        return None;
    }

    let query = &raw[prefix_len..];
    let mut thread_id: Option<String> = None;
    let mut account_id: Option<String> = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = pair.split_once('=')?;
        let key = percent_decode_utf8(raw_key)?.trim().to_ascii_lowercase();
        match key.as_str() {
            "thread_id" => {
                thread_id = Some(percent_decode_utf8(raw_val)?);
            }
            "account_id" => {
                account_id = Some(percent_decode_utf8(raw_val)?);
            }
            _ => {}
        }
    }

    let thread_id = thread_id?;
    build_open_thread_event(&thread_id, account_id)
}

/// Extracts the first valid notification open-thread activation event from process CLI arguments
/// (`args[1..]`), always skipping `args[0]` (the executable path).
pub fn extract_single_instance_notification_event(
    args: &[String],
) -> Option<NotificationOpenThreadEvent> {
    args.iter()
        .skip(1)
        .find_map(|arg| parse_notification_open_thread_arg(arg))
}

fn focus_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// Restores/unminimizes/shows/focuses the `"main"` window (even when hidden in the Windows tray)
/// and emits `EVENT_NOTIFICATION_OPEN_THREAD` to `"main"` with the sanitized payload.
pub fn dispatch_open_thread(
    app: &AppHandle,
    thread_id: &str,
    account_id: Option<String>,
) -> bool {
    focus_main_window(app);
    let Some(payload) = build_open_thread_event(thread_id, account_id) else {
        return false;
    };
    app.emit_to("main", EVENT_NOTIFICATION_OPEN_THREAD, payload)
        .is_ok()
}

/// Formats the 1-click action button label for a Windows verification code toast.
pub fn format_copy_code_action_label(code: &str) -> String {
    let cleaned = strip_control_chars_and_trim(code);
    if cleaned.is_empty() {
        "Copy code".to_string()
    } else {
        format!("Copy {cleaned}")
    }
}

/// Encodes a sanitized notification copy-code action argument
/// (`hearth-notification://copy-code?code=...`).
pub fn encode_notification_copy_code_arg(code: &str) -> Option<String> {
    let cleaned = strip_control_chars_and_trim(code);
    if cleaned.is_empty()
        || cleaned.chars().count() > MAX_NOTIFICATION_CODE_CHARS
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    let encoded = format!(
        "{NOTIFICATION_COPY_CODE_ARG_PREFIX}code={}",
        percent_encode_component(&cleaned)
    );
    if encoded.len() > MAX_NOTIFICATION_ARG_BYTES {
        return None;
    }
    Some(encoded)
}

/// Parses and validates a `hearth-notification://copy-code?code=...` action argument.
pub fn parse_notification_copy_code_arg(raw: &str) -> Option<String> {
    if raw.len() > MAX_NOTIFICATION_ARG_BYTES {
        return None;
    }
    let prefix_len = NOTIFICATION_COPY_CODE_ARG_PREFIX.len();
    let prefix = raw.as_bytes().get(..prefix_len)?;
    if !prefix.eq_ignore_ascii_case(NOTIFICATION_COPY_CODE_ARG_PREFIX.as_bytes()) {
        return None;
    }
    let query = &raw[prefix_len..];
    let mut code: Option<String> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = pair.split_once('=')?;
        let key = percent_decode_utf8(raw_key)?.trim().to_ascii_lowercase();
        if key == "code" {
            code = Some(percent_decode_utf8(raw_val)?);
        }
    }
    let cleaned = strip_control_chars_and_trim(&code?);
    if cleaned.is_empty()
        || cleaned.chars().count() > MAX_NOTIFICATION_CODE_CHARS
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    Some(cleaned)
}

/// Extracts the first valid copy-code action argument from process CLI args (`args[1..]`).
pub fn extract_single_instance_copy_code_arg(args: &[String]) -> Option<String> {
    args.iter()
        .skip(1)
        .find_map(|arg| parse_notification_copy_code_arg(arg))
}

/// Copies plain text directly to the OS clipboard without stealing foreground window focus.
/// Never logs the copied text.
pub fn copy_text_to_system_clipboard(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        let c_text = to_c_string_sanitized(text);
        unsafe { macos_ffi::hearth_macos_copy_text_to_clipboard(c_text.as_ptr()) }
    }
    #[cfg(target_os = "windows")]
    {
        copy_text_to_windows_clipboard(text)
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = text;
        false
    }
}

#[cfg(target_os = "windows")]
fn copy_text_to_windows_clipboard(text: &str) -> bool {
    use std::ptr::{copy_nonoverlapping, null_mut};
    use std::thread;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };

    const CF_UNICODETEXT: u32 = 13;

    let mut utf16: Vec<u16> = text.encode_utf16().collect();
    utf16.push(0);
    let byte_len = utf16.len() * std::mem::size_of::<u16>();

    unsafe {
        let mut opened = false;
        for attempt in 0..3 {
            if OpenClipboard(null_mut()) != 0 {
                opened = true;
                break;
            }
            if attempt < 2 {
                thread::sleep(Duration::from_millis(10));
            }
        }
        if !opened {
            return false;
        }

        let ok = (|| {
            if EmptyClipboard() == 0 {
                return false;
            }
            let h_mem = GlobalAlloc(GMEM_MOVEABLE, byte_len);
            if h_mem.is_null() {
                return false;
            }
            let ptr = GlobalLock(h_mem);
            if ptr.is_null() {
                GlobalFree(h_mem);
                return false;
            }
            copy_nonoverlapping(utf16.as_ptr() as *const u8, ptr as *mut u8, byte_len);
            GlobalUnlock(h_mem);

            // On success Windows owns `h_mem`; only free it if SetClipboardData fails.
            if SetClipboardData(CF_UNICODETEXT, h_mem).is_null() {
                GlobalFree(h_mem);
                return false;
            }
            true
        })();

        CloseClipboard();
        ok
    }
}

/// Handles single-instance CLI arguments forwarded on Windows when a notification activation
/// launches a second instance with a `hearth-notification://copy-code?...`,
/// `hearth-notification://open-thread?...`, or `hearth-notification://open-scheduled?...` argument.
///
/// Returns `true` when a valid notification argument was found and dispatched, or `false`
/// when no valid notification argument was present so fallback handlers (e.g. `mailto:`) can run.
pub fn handle_single_instance_notification_args(app: &AppHandle, args: &[String]) -> bool {
    if let Some(code) = extract_single_instance_copy_code_arg(args) {
        let _ = copy_text_to_system_clipboard(&code);
        return true;
    }
    if let Some(sched) = extract_single_instance_scheduled_notification_event(args) {
        let _ = dispatch_open_scheduled(app, &sched.queue_id, sched.account_id);
        return true;
    }
    let Some(event) = extract_single_instance_notification_event(args) else {
        return false;
    };
    let _ = dispatch_open_thread(app, &event.thread_id, event.account_id);
    true
}

// ---------------------------------------------------------------------------
// Scheduled-send notification deep-link buffer, builders & headless delivery (AC 104)
// ---------------------------------------------------------------------------

#[derive(Default)]
struct PendingScheduledNotificationInner {
    frontend_ready: bool,
    pending: Option<NotificationOpenScheduledEvent>,
}

/// Buffers a scheduled-send notification click that arrives during cold start before the main
/// webview subscribes to `hearth://notification-open-scheduled`.
#[derive(Default)]
pub struct PendingScheduledNotificationState {
    inner: Mutex<PendingScheduledNotificationInner>,
}

impl PendingScheduledNotificationState {
    /// Records a scheduled notification deep-link event.
    ///
    /// Returns `Some(event)` if the frontend is already listening (caller should emit live),
    /// or `None` if buffered for `take_pending`.
    pub fn enqueue_or_dispatch(
        &self,
        event: NotificationOpenScheduledEvent,
    ) -> Option<NotificationOpenScheduledEvent> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.frontend_ready {
            Some(event)
        } else {
            guard.pending = Some(event);
            None
        }
    }

    /// Marks the frontend ready and drains any buffered cold-start scheduled notification click.
    pub fn take_pending(&self) -> Option<NotificationOpenScheduledEvent> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.frontend_ready = true;
        guard.pending.take()
    }
}

/// Called once by the main webview after subscribing to `hearth://notification-open-scheduled`
/// to drain any cold-start scheduled notification deep-link (AC 104).
#[tauri::command]
pub fn take_pending_scheduled_notification(
    state: State<'_, PendingScheduledNotificationState>,
) -> Option<NotificationOpenScheduledEvent> {
    state.take_pending()
}

/// Builds a sanitized [`NotificationOpenScheduledEvent`] payload when `queue_id` is valid.
pub fn build_open_scheduled_event(
    queue_id: &str,
    account_id: Option<String>,
) -> Option<NotificationOpenScheduledEvent> {
    let clean_queue_id = sanitize_notification_id(queue_id)?;
    let clean_account_id = match account_id {
        Some(raw) => {
            let cleaned = strip_control_chars_and_trim(&raw);
            if cleaned.is_empty() {
                None
            } else if cleaned.chars().count() > MAX_NOTIFICATION_ID_CHARS {
                return None;
            } else {
                Some(cleaned)
            }
        }
        None => None,
    };
    Some(NotificationOpenScheduledEvent {
        queue_id: clean_queue_id,
        account_id: clean_account_id,
    })
}

/// Encodes a sanitized protocol URI for opening a scheduled send item on Windows
/// (`hearth-notification://open-scheduled?queue_id=...[&account_id=...]`).
pub fn encode_notification_open_scheduled_arg(
    queue_id: &str,
    account_id: Option<&str>,
) -> Option<String> {
    let payload = build_open_scheduled_event(queue_id, account_id.map(ToString::to_string))?;
    let mut encoded = format!(
        "{NOTIFICATION_OPEN_SCHEDULED_ARG_PREFIX}queue_id={}",
        percent_encode_component(&payload.queue_id)
    );
    if let Some(ref acc) = payload.account_id {
        encoded.push_str("&account_id=");
        encoded.push_str(&percent_encode_component(acc));
    }
    if encoded.len() > MAX_NOTIFICATION_ARG_BYTES {
        return None;
    }
    Some(encoded)
}

/// Parses and sanitizes `hearth-notification://open-scheduled?queue_id=...[&account_id=...]`.
pub fn parse_notification_open_scheduled_arg(raw: &str) -> Option<NotificationOpenScheduledEvent> {
    if raw.len() > MAX_NOTIFICATION_ARG_BYTES {
        return None;
    }
    let prefix_len = NOTIFICATION_OPEN_SCHEDULED_ARG_PREFIX.len();
    let prefix = raw.as_bytes().get(..prefix_len)?;
    if !prefix.eq_ignore_ascii_case(NOTIFICATION_OPEN_SCHEDULED_ARG_PREFIX.as_bytes()) {
        return None;
    }

    let query = &raw[prefix_len..];
    let mut queue_id: Option<String> = None;
    let mut account_id: Option<String> = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = pair.split_once('=')?;
        let key = percent_decode_utf8(raw_key)?.trim().to_ascii_lowercase();
        match key.as_str() {
            "queue_id" => {
                queue_id = Some(percent_decode_utf8(raw_val)?);
            }
            "account_id" => {
                account_id = Some(percent_decode_utf8(raw_val)?);
            }
            _ => {}
        }
    }

    let queue_id = queue_id?;
    build_open_scheduled_event(&queue_id, account_id)
}

/// Extracts the first valid scheduled notification deep-link event from process CLI arguments
/// (`args[1..]`), always skipping `args[0]`.
pub fn extract_single_instance_scheduled_notification_event(
    args: &[String],
) -> Option<NotificationOpenScheduledEvent> {
    args.iter()
        .skip(1)
        .find_map(|arg| parse_notification_open_scheduled_arg(arg))
}

/// Dispatches a scheduled notification click: focuses `"main"`, buffers into
/// [`PendingScheduledNotificationState`] if the webview hasn't mounted yet, or emits
/// `EVENT_NOTIFICATION_OPEN_SCHEDULED` immediately when mounted.
pub fn dispatch_open_scheduled(
    app: &AppHandle,
    queue_id: &str,
    account_id: Option<String>,
) -> bool {
    focus_main_window(app);
    let Some(payload) = build_open_scheduled_event(queue_id, account_id) else {
        return false;
    };
    if let Some(pending_state) = app.try_state::<PendingScheduledNotificationState>() {
        if let Some(live_payload) = pending_state.enqueue_or_dispatch(payload) {
            return app
                .emit_to("main", EVENT_NOTIFICATION_OPEN_SCHEDULED, live_payload)
                .is_ok();
        }
        return true;
    }
    app.emit_to("main", EVENT_NOTIFICATION_OPEN_SCHEDULED, payload)
        .is_ok()
}

/// Scans startup CLI args (`args[1..]`) for a cold-start `hearth-notification://open-scheduled?...`
/// deep link and buffers it in [`PendingScheduledNotificationState`].
pub fn handle_startup_scheduled_notification_args(app: &AppHandle, args: &[String]) -> bool {
    let Some(event) = extract_single_instance_scheduled_notification_event(args) else {
        return false;
    };
    dispatch_open_scheduled(app, &event.queue_id, event.account_id)
}

/// Local notification payload for scheduled-send outcomes and background helper status alerts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduledNotificationSpec {
    pub identifier: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub body: String,
    pub queue_id: Option<String>,
    pub account_id: Option<String>,
    pub quiet: bool,
}

fn display_scheduled_subject(subject: &str) -> String {
    let trimmed = subject.trim();
    if trimmed.is_empty() {
        "(No subject)".to_string()
    } else {
        truncate_chars(trimmed, MAX_SUBJECT_CHARS)
    }
}

/// Builds the quiet notification shown when the background helper sends a scheduled message.
pub fn build_scheduled_sent_notification(
    queue_id: &str,
    account_id: &str,
    subject: &str,
) -> ScheduledNotificationSpec {
    let subj = display_scheduled_subject(subject);
    ScheduledNotificationSpec {
        identifier: format!("hearth-sched-sent-{queue_id}"),
        title: format!("Sent: {subj}"),
        subtitle: None,
        body: "Scheduled message sent.".to_string(),
        queue_id: None,
        account_id: Some(account_id.to_string()),
        quiet: true,
    }
}

/// Builds the notification shown when a scheduled message fails to send (AC 71, 104).
pub fn build_scheduled_failed_notification(
    queue_id: &str,
    account_id: &str,
    subject: &str,
    reason: &str,
) -> ScheduledNotificationSpec {
    let subj = display_scheduled_subject(subject);
    let clean_reason = truncate_chars(reason.trim(), MAX_SNIPPET_CHARS);
    ScheduledNotificationSpec {
        identifier: format!("hearth-sched-failed-{queue_id}"),
        title: format!("Couldn't send scheduled message: {subj}"),
        subtitle: None,
        body: if clean_reason.is_empty() {
            "Open Hearth to review this scheduled message.".to_string()
        } else {
            clean_reason
        },
        queue_id: Some(queue_id.to_string()),
        account_id: Some(account_id.to_string()),
        quiet: false,
    }
}

/// Builds the notification shown when a scheduled message is held (>= 12 hours late) (AC 67, 104).
pub fn build_scheduled_missed_notification(
    queue_id: &str,
    account_id: &str,
    subject: &str,
) -> ScheduledNotificationSpec {
    let subj = display_scheduled_subject(subject);
    ScheduledNotificationSpec {
        identifier: format!("hearth-sched-missed-{queue_id}"),
        title: format!("Scheduled message not sent: {subj}"),
        subtitle: None,
        body: "Scheduled time passed. Open Hearth to send, reschedule, or cancel it.".to_string(),
        queue_id: Some(queue_id.to_string()),
        account_id: Some(account_id.to_string()),
        quiet: false,
    }
}

/// Builds the notification shown when the helper cannot read the OS credential store (AC 101).
pub fn build_helper_credential_store_notification() -> ScheduledNotificationSpec {
    ScheduledNotificationSpec {
        identifier: "hearth-sched-helper-cred-store".to_string(),
        title: "Hearth couldn't send a scheduled message in the background.".to_string(),
        subtitle: None,
        body: "Open Hearth to send it.".to_string(),
        queue_id: None,
        account_id: None,
        quiet: false,
    }
}

/// Builds the one-time notification shown when the OS has disabled the background helper (AC 105).
pub fn build_helper_os_disabled_notification() -> ScheduledNotificationSpec {
    ScheduledNotificationSpec {
        identifier: "hearth-sched-helper-os-disabled".to_string(),
        title: "Background send helper is off in system settings".to_string(),
        subtitle: None,
        body: "Scheduled messages will send the next time you open Hearth.".to_string(),
        queue_id: None,
        account_id: None,
        quiet: false,
    }
}

/// Builds a Windows WinRT Toast XML payload with optional `activationType="protocol"` deep-link
/// so clicking a toast posted by the short-lived `--background-send` helper opens Hearth Mail
/// directly to Drafts -> Scheduled even hours after the helper has exited (AC 104).
pub fn build_windows_scheduled_toast_xml(spec: &ScheduledNotificationSpec) -> String {
    use crate::send_helper::xml_escape;

    let launch_uri = spec
        .queue_id
        .as_deref()
        .and_then(|qid| encode_notification_open_scheduled_arg(qid, spec.account_id.as_deref()));
    let toast_attrs = match launch_uri {
        Some(uri) => format!(
            r#" activationType="protocol" launch="{}""#,
            xml_escape(&uri)
        ),
        None => String::new(),
    };
    let title = xml_escape(&spec.title);
    let body = xml_escape(&spec.body);
    let subtitle_xml = spec
        .subtitle
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("<text>{}</text>", xml_escape(s)))
        .unwrap_or_default();
    let audio_xml = if spec.quiet {
        r#"<audio silent="true"/>"#
    } else {
        ""
    };
    format!(
        r#"<toast{toast_attrs}><visual><binding template="ToastGeneric"><text>{title}</text>{subtitle_xml}<text>{body}</text></binding></visual>{audio_xml}</toast>"#
    )
}

/// Delivers a scheduled-send or background-helper notification via macOS `UNUserNotificationCenter`
/// or Windows WinRT XML Toast (works both inside the full app AND from the headless
/// `--background-send` helper process). Never logs subjects or addresses.
pub fn deliver_scheduled_notification(spec: &ScheduledNotificationSpec, wait_sync: bool) -> bool {
    #[cfg(target_os = "macos")]
    {
        let c_id = to_c_string_sanitized(&spec.identifier);
        let c_title = to_c_string_sanitized(&spec.title);
        let c_subtitle = to_c_string_sanitized(spec.subtitle.as_deref().unwrap_or_default());
        let c_body = to_c_string_sanitized(&spec.body);
        let c_queue = to_c_string_sanitized(spec.queue_id.as_deref().unwrap_or_default());
        let c_account = to_c_string_sanitized(spec.account_id.as_deref().unwrap_or_default());

        unsafe {
            macos_ffi::hearth_macos_notifications_deliver_scheduled(
                c_id.as_ptr(),
                c_title.as_ptr(),
                c_subtitle.as_ptr(),
                c_body.as_ptr(),
                c_queue.as_ptr(),
                c_account.as_ptr(),
                spec.quiet,
                wait_sync,
            )
        }
    }
    #[cfg(target_os = "windows")]
    {
        let _ = wait_sync;
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.display().to_string()));
        let bundle_id = APP_HANDLE
            .get()
            .map(|app| app.config().identifier.as_str())
            .unwrap_or(HEARTH_BUNDLE_IDENTIFIER);
        let app_id = resolve_windows_toast_app_id(exe_dir.as_deref(), bundle_id);

        if deliver_windows_protocol_toast(&app_id, spec) {
            return true;
        }

        // Fallback to `tauri_winrt_notification::Toast` if direct WinRT XML delivery is unavailable.
        use tauri_winrt_notification::Toast;
        let mut toast = Toast::new(&app_id).title(spec.title.as_str());
        if !spec.body.trim().is_empty() {
            toast = toast.text1(spec.body.as_str());
        }
        if let Some(app) = APP_HANDLE.get() {
            let app_handle = app.clone();
            let queue_id = spec.queue_id.clone();
            let account_id = spec.account_id.clone();
            toast = toast.on_activated(move |_action| {
                if let Some(ref qid) = queue_id {
                    let _ = dispatch_open_scheduled(&app_handle, qid, account_id.clone());
                } else {
                    focus_main_window(&app_handle);
                }
                Ok(())
            });
        }
        toast.show().is_ok()
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = (spec, wait_sync);
        false
    }
}

#[cfg(target_os = "windows")]
fn deliver_windows_protocol_toast(app_id: &str, spec: &ScheduledNotificationSpec) -> bool {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let xml = build_windows_scheduled_toast_xml(spec);
    let Ok(doc) = XmlDocument::new() else {
        return false;
    };
    if doc.LoadXml(&HSTRING::from(xml)).is_err() {
        return false;
    }
    let Ok(toast) = ToastNotification::CreateToastNotification(&doc) else {
        return false;
    };
    let Ok(notifier) = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))
    else {
        return false;
    };
    notifier.Show(&toast).is_ok()
}

/// Resolves the Windows AppUserModelID (`app_id`) for WinRT toast delivery.
///
/// Installed NSIS builds use the app's stable Tauri bundle identifier (`com.hearthmail.app`,
/// which NSIS writes to the Start Menu shortcut's `System.AppUserModel.ID`). Unbundled Cargo
/// `target/debug` or `target/release` dev/test runs fall back to PowerShell's registered AUMID,
/// matching `tauri-plugin-notification`.
pub fn resolve_windows_toast_app_id(exe_dir: Option<&str>, bundle_identifier: &str) -> String {
    let is_cargo_target_dir = exe_dir.is_some_and(|dir| {
        let normalized = dir
            .trim()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase();
        normalized.ends_with("/target/debug")
            || normalized.ends_with("/target/release")
            || normalized.ends_with("/target/debug/deps")
            || normalized.ends_with("/target/release/deps")
            || matches!(
                normalized.as_str(),
                "target/debug" | "target/release" | "target/debug/deps" | "target/release/deps"
            )
    });
    let trimmed_id = bundle_identifier.trim();
    if !is_cargo_target_dir && !trimmed_id.is_empty() {
        trimmed_id.to_string()
    } else {
        WINDOWS_FALLBACK_POWERSHELL_APP_ID.to_string()
    }
}

/// Formats a `LocalNotification`'s body text for platforms without a separate subtitle field
/// (such as single-body toast renderers), combining subtitle and body cleanly.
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

/// Splits a `LocalNotification`'s subtitle and body into the secondary text lines (`text1`,
/// optional `text2`) rendered beneath `title` in a Windows WinRT toast.
pub fn windows_toast_text_lines(notification: &LocalNotification) -> (String, Option<String>) {
    match notification
        .subtitle
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(subtitle) => {
            let body = notification.body.trim();
            if body.is_empty() || body == subtitle {
                (subtitle.to_string(), None)
            } else {
                (subtitle.to_string(), Some(body.to_string()))
            }
        }
        None => (notification.body.trim().to_string(), None),
    }
}

/// Delivers one local alert via macOS `UNUserNotificationCenter` or Windows WinRT toast
/// notifications (`tauri-winrt-notification`) with click-to-open-thread activation.
/// Safe no-op in unbundled test processes.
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
        let c_code = to_c_string_sanitized(
            notification
                .verification_code
                .as_deref()
                .unwrap_or_default(),
        );

        unsafe {
            macos_ffi::hearth_macos_notifications_deliver(
                c_id.as_ptr(),
                c_title.as_ptr(),
                c_subtitle.as_ptr(),
                c_body.as_ptr(),
                c_thread.as_ptr(),
                c_account.as_ptr(),
                c_code.as_ptr(),
            )
        }
    }
    #[cfg(target_os = "windows")]
    {
        use tauri_winrt_notification::Toast;

        let Some(app) = APP_HANDLE.get() else {
            return false;
        };
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.display().to_string()));
        let app_id =
            resolve_windows_toast_app_id(exe_dir.as_deref(), app.config().identifier.as_str());
        let (line1, line2) = windows_toast_text_lines(notification);
        let mut toast = Toast::new(&app_id).title(notification.title.as_str());
        if !line1.is_empty() {
            toast = toast.text1(line1.as_str());
        }
        if let Some(ref second_line) = line2 {
            toast = toast.text2(second_line.as_str());
        }
        if let Some(ref code) = notification.verification_code {
            if let Some(action_arg) = encode_notification_copy_code_arg(code) {
                let label = format_copy_code_action_label(code);
                toast = toast.add_button(label.as_str(), action_arg.as_str());
            }
        }

        let app_handle = app.clone();
        let thread_id = notification.thread_id.clone();
        let account_id = notification.account_id.clone();
        toast = toast.on_activated(move |action| {
            if let Some(code) = action.as_deref().and_then(parse_notification_copy_code_arg) {
                let _ = copy_text_to_system_clipboard(&code);
                return Ok(());
            }
            if let Some(ref tid) = thread_id {
                let _ = dispatch_open_thread(&app_handle, tid, account_id.clone());
            } else {
                focus_main_window(&app_handle);
            }
            Ok(())
        });

        toast.show().is_ok()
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
            body_text: None,
            body_html: None,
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
            phishing_risk: None,
        }
    }

    fn allow_all_config() -> NotificationsConfig {
        NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec![],
            verification_codes: true,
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
            verification_codes: true,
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
            verification_codes: true,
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
            verification_code: None,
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
            verification_code: None,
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
    fn windows_toast_text_lines_splits_subtitle_and_body_cleanly() {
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
            verification_code: None,
        };
        assert_eq!(
            windows_toast_text_lines(&alert),
            (
                "Needs Reply · Schedule".to_string(),
                Some("Checking in on the schedule".to_string())
            )
        );

        // Deduplicates when body matches subtitle.
        alert.body = "Needs Reply · Schedule".to_string();
        assert_eq!(
            windows_toast_text_lines(&alert),
            ("Needs Reply · Schedule".to_string(), None)
        );

        // Empty body with subtitle renders only subtitle.
        alert.body = "   ".to_string();
        assert_eq!(
            windows_toast_text_lines(&alert),
            ("Needs Reply · Schedule".to_string(), None)
        );

        // Missing subtitle falls back to trimmed body on line 1.
        alert.subtitle = None;
        alert.body = "  Plain snippet  ".to_string();
        assert_eq!(
            windows_toast_text_lines(&alert),
            ("Plain snippet".to_string(), None)
        );

        // Burst summary preserves multi-line body on line 2.
        alert.subtitle = Some("Needs Reply: Sam Patel — Lunch tomorrow?".to_string());
        alert.body = "Needs Reply: Jordan Lee — Draft\n+2 more".to_string();
        alert.is_summary = true;
        assert_eq!(
            windows_toast_text_lines(&alert),
            (
                "Needs Reply: Sam Patel — Lunch tomorrow?".to_string(),
                Some("Needs Reply: Jordan Lee — Draft\n+2 more".to_string())
            )
        );
    }

    #[test]
    fn windows_toast_app_id_uses_bundle_id_when_installed_and_powershell_in_cargo_target() {
        assert_eq!(
            resolve_windows_toast_app_id(
                Some(r"C:\Users\alex\AppData\Local\Hearth Mail"),
                "com.hearthmail.app"
            ),
            "com.hearthmail.app"
        );
        assert_eq!(
            resolve_windows_toast_app_id(None, "com.hearthmail.app"),
            "com.hearthmail.app"
        );

        for dev_dir in [
            r"C:\src\hearth-mail\target\debug",
            r"C:\src\hearth-mail\target\release",
            r"C:\src\hearth-mail\target\debug\deps",
            r"C:\src\hearth-mail\target\release\deps",
            r"C:\SRC\HEARTH-MAIL\TARGET\DEBUG\",
            "/Users/alex/src/hearth-mail/target/debug",
            "target/release",
        ] {
            assert_eq!(
                resolve_windows_toast_app_id(Some(dev_dir), "com.hearthmail.app"),
                WINDOWS_FALLBACK_POWERSHELL_APP_ID,
                "expected PowerShell fallback for Cargo target dir `{dev_dir}`"
            );
        }

        // Empty bundle identifier falls back safely.
        assert_eq!(
            resolve_windows_toast_app_id(Some(r"C:\Program Files\Hearth Mail"), "   "),
            WINDOWS_FALLBACK_POWERSHELL_APP_ID
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_powershell_app_id_matches_winrt_crate_constant() {
        assert_eq!(
            WINDOWS_FALLBACK_POWERSHELL_APP_ID,
            tauri_winrt_notification::Toast::POWERSHELL_APP_ID
        );
    }

    #[test]
    fn notification_activation_arg_round_trips_thread_and_account_ids() {
        let encoded = encode_notification_open_thread_arg("thr/123+abc=42", Some("acc work:1"))
            .expect("valid encoded arg");
        assert!(encoded.starts_with(NOTIFICATION_OPEN_THREAD_ARG_PREFIX));

        let parsed = parse_notification_open_thread_arg(&encoded).expect("valid parsed event");
        assert_eq!(
            parsed,
            NotificationOpenThreadEvent {
                thread_id: "thr/123+abc=42".to_string(),
                account_id: Some("acc work:1".to_string()),
            }
        );

        // Thread ID only (account_id omitted or whitespace-only).
        let encoded_no_acc =
            encode_notification_open_thread_arg("thr-only", None).expect("valid encoded arg");
        assert!(!encoded_no_acc.contains("account_id"));
        assert_eq!(
            parse_notification_open_thread_arg(&encoded_no_acc),
            Some(NotificationOpenThreadEvent {
                thread_id: "thr-only".to_string(),
                account_id: None,
            })
        );

        let encoded_blank_acc =
            encode_notification_open_thread_arg("thr-only", Some("   \t\n  "))
                .expect("blank account_id omitted cleanly");
        assert_eq!(encoded_blank_acc, encoded_no_acc);

        // Case-insensitive scheme/prefix and parameter names, ignoring unknown extra params.
        let parsed_ci = parse_notification_open_thread_arg(
            "HEARTH-NOTIFICATION://OPEN-THREAD?THREAD_ID=thr-9&extra=ignored&ACCOUNT_ID=acc-2",
        )
        .expect("case-insensitive parse");
        assert_eq!(
            parsed_ci,
            NotificationOpenThreadEvent {
                thread_id: "thr-9".to_string(),
                account_id: Some("acc-2".to_string()),
            }
        );
    }

    #[test]
    fn notification_activation_arg_strips_control_chars_and_rejects_malformed_or_oversized() {
        // Control chars stripped cleanly during both encoding and parsing.
        let built = build_open_thread_event(
            "  thr-\0\r\n\t123\x1b\x7f  ",
            Some("  acc-\r\nwork\0  ".to_string()),
        )
        .expect("sanitized payload");
        assert_eq!(
            built,
            NotificationOpenThreadEvent {
                thread_id: "thr-123".to_string(),
                account_id: Some("acc-work".to_string()),
            }
        );

        let parsed_ctrl = parse_notification_open_thread_arg(
            "hearth-notification://open-thread?thread_id=thr%00%0D%0A-7%1B&account_id=acc%0A-1%7F",
        )
        .expect("control chars stripped on parse");
        assert_eq!(
            parsed_ctrl,
            NotificationOpenThreadEvent {
                thread_id: "thr-7".to_string(),
                account_id: Some("acc-1".to_string()),
            }
        );

        // Malformed, unknown, missing-id, and oversized args are rejected.
        let oversized_arg = format!(
            "{NOTIFICATION_OPEN_THREAD_ARG_PREFIX}thread_id={}",
            "a".repeat(MAX_NOTIFICATION_ARG_BYTES)
        );
        let oversized_thread = format!(
            "{NOTIFICATION_OPEN_THREAD_ARG_PREFIX}thread_id={}",
            "t".repeat(MAX_NOTIFICATION_ID_CHARS + 1)
        );
        let oversized_account = format!(
            "{NOTIFICATION_OPEN_THREAD_ARG_PREFIX}thread_id=t-1&account_id={}",
            "a".repeat(MAX_NOTIFICATION_ID_CHARS + 1)
        );

        for bad in [
            "",
            "--open-thread=t-1",
            "mailto:alex@example.com",
            "https://example.com/?thread_id=t-1",
            "hearth-notification://open-thread",
            "hearth-notification://other?thread_id=t-1",
            "hearth-notification://open-thread?",
            "hearth-notification://open-thread?account_id=acc-1",
            "hearth-notification://open-thread?thread_id=",
            "hearth-notification://open-thread?thread_id=%00%0D%0A%20",
            "hearth-notification://open-thread?thread_id=bad%ZZ",
            "hearth-notification://open-thread?thread_id=bad%2",
            "hearth-notification://open-thread?thread_id=%FF",
            "hearth-notification://open-thread?thread_id=t-1&account_id=bad%ZZ",
            "hearth-notification://open-thread?thread_id=t-1&dangling_key_without_equals",
            oversized_arg.as_str(),
            oversized_thread.as_str(),
            oversized_account.as_str(),
        ] {
            assert!(
                parse_notification_open_thread_arg(bad).is_none(),
                "expected `{bad}` to be rejected"
            );
        }

        // Oversized or empty inputs to encoder also return None.
        assert!(encode_notification_open_thread_arg("", None).is_none());
        assert!(encode_notification_open_thread_arg("\r\n\t", Some("acc-1")).is_none());
        assert!(
            encode_notification_open_thread_arg(&"t".repeat(MAX_NOTIFICATION_ID_CHARS + 1), None)
                .is_none()
        );
        assert!(encode_notification_open_thread_arg(
            "t-1",
            Some(&"a".repeat(MAX_NOTIFICATION_ID_CHARS + 1))
        )
        .is_none());
    }

    #[test]
    fn single_instance_notification_extraction_skips_argv0_and_ignores_unrelated_args() {
        let valid_arg =
            encode_notification_open_thread_arg("thr-42", Some("acc-work")).expect("valid arg");

        // argv[0] MUST always be skipped even if crafted to look like a notification arg.
        let only_argv0 = vec![valid_arg.clone()];
        assert!(extract_single_instance_notification_event(&only_argv0).is_none());

        // Plain launch or mailto launch returns None so mailto fallback runs.
        let mailto_launch = vec![
            r"C:\Users\alex\AppData\Local\Hearth Mail\hearth-mail.exe".to_string(),
            "mailto:alex@example.com?subject=Hi".to_string(),
        ];
        assert!(extract_single_instance_notification_event(&mailto_launch).is_none());

        // Valid arg after argv[0] and unrelated flags is extracted cleanly.
        let mixed = vec![
            "hearth-notification://open-thread?thread_id=ignored-argv0".to_string(),
            "--minimized".to_string(),
            "https://example.com".to_string(),
            valid_arg,
        ];
        assert_eq!(
            extract_single_instance_notification_event(&mixed),
            Some(NotificationOpenThreadEvent {
                thread_id: "thr-42".to_string(),
                account_id: Some("acc-work".to_string()),
            })
        );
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
                    decision_signals: None,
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

    #[test]
    fn scheduled_notification_arg_round_trip_and_sanitization() {
        let encoded = encode_notification_open_scheduled_arg("queue-42", Some("acc-work"))
            .expect("valid scheduled arg");
        assert!(encoded.starts_with(NOTIFICATION_OPEN_SCHEDULED_ARG_PREFIX));

        let parsed = parse_notification_open_scheduled_arg(&encoded).expect("parsed event");
        assert_eq!(parsed.queue_id, "queue-42");
        assert_eq!(parsed.account_id.as_deref(), Some("acc-work"));

        // Argv[0] is always skipped.
        let extracted = extract_single_instance_scheduled_notification_event(&[
            encoded.clone(),
            "--unrelated".to_string(),
            encoded.clone(),
        ])
        .expect("extracted from argv[2]");
        assert_eq!(extracted.queue_id, "queue-42");

        // Rejects thread URLs and empty queue_id.
        assert!(parse_notification_open_scheduled_arg(
            "hearth-notification://open-thread?thread_id=t-1"
        )
        .is_none());
        assert!(parse_notification_open_scheduled_arg(
            "hearth-notification://open-scheduled?queue_id="
        )
        .is_none());
    }

    #[test]
    fn pending_scheduled_notification_state_buffers_cold_start_then_emits_live() {
        let state = PendingScheduledNotificationState::default();
        let ev1 = NotificationOpenScheduledEvent {
            queue_id: "q-cold".to_string(),
            account_id: Some("acc-1".to_string()),
        };
        assert!(state.enqueue_or_dispatch(ev1.clone()).is_none());
        assert_eq!(state.take_pending(), Some(ev1));
        assert!(state.take_pending().is_none());

        let ev2 = NotificationOpenScheduledEvent {
            queue_id: "q-live".to_string(),
            account_id: None,
        };
        assert_eq!(state.enqueue_or_dispatch(ev2.clone()), Some(ev2));
    }

    #[test]
    fn windows_scheduled_toast_xml_encodes_protocol_launch_and_quiet_audio() {
        let failed = build_scheduled_failed_notification(
            "q-123",
            "acc-work",
            "Q4 <Budget> & Plan",
            "Sign in again to send.",
        );
        let xml = build_windows_scheduled_toast_xml(&failed);
        assert!(xml.contains(r#"activationType="protocol""#));
        assert!(xml.contains(
            r#"launch="hearth-notification://open-scheduled?queue_id=q-123&amp;account_id=acc-work""#
        ));
        assert!(xml.contains("Couldn&apos;t send scheduled message: Q4 &lt;Budget&gt; &amp; Plan"));
        assert!(!xml.contains(r#"<audio silent="true"/>"#));

        let sent = build_scheduled_sent_notification("q-124", "acc-work", "Weekly note");
        let sent_xml = build_windows_scheduled_toast_xml(&sent);
        assert!(sent_xml.contains("Sent: Weekly note"));
        assert!(sent_xml.contains(r#"<audio silent="true"/>"#));
        assert!(!sent_xml.contains(r#"activationType="protocol""#));
    }

    #[test]
    fn verification_code_notifications_bypass_category_filter_and_survive_bursts() {
        let cfg = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["primary".to_string(), "needs-reply".to_string()],
            verification_codes: true,
            quiet_hours: QuietHoursConfig::default(),
        };
        let seen = HashSet::new();

        let mut otp = base_candidate("m-otp", "t-otp", Some("cat-updates"), dt(12, 5, 0));
        otp.sub_category_id = Some("cat-security".to_string());
        otp.sender_name = Some("Acme Security".to_string());
        otp.subject = "Your Acme verification code".to_string();
        otp.snippet = "Use verification code 482910 to sign in.".to_string();

        // Burst of 4 regular primary messages + 1 OTP in Updates > Security.
        let r1 = base_candidate("m-1", "t-1", Some("cat-primary"), dt(12, 1, 0));
        let r2 = base_candidate("m-2", "t-2", Some("cat-primary"), dt(12, 2, 0));
        let r3 = base_candidate("m-3", "t-3", Some("cat-primary"), dt(12, 3, 0));
        let r4 = base_candidate("m-4", "t-4", Some("cat-primary"), dt(12, 4, 0));

        let plan = plan_notifications(
            &[r1, r2, r3, r4, otp.clone()],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );

        // OTP gets its own dedicated alert first (never buried in the burst summary).
        assert_eq!(plan.alerts.len(), 2);
        assert_eq!(plan.alerts[0].thread_id.as_deref(), Some("t-otp"));
        assert_eq!(plan.alerts[0].title, "Acme Security");
        assert_eq!(
            plan.alerts[0].subtitle.as_deref(),
            Some("Verification code: 482910")
        );
        assert_eq!(plan.alerts[0].verification_code.as_deref(), Some("482910"));
        assert!(!plan.alerts[0].is_summary);

        // Remaining 4 regular threads coalesce into a summary alert.
        assert!(plan.alerts[1].is_summary);
        assert!(plan.alerts[1].verification_code.is_none());

        // When verification_codes setting is turned off, Updates > Security is filtered out.
        let mut disabled_otp_cfg = cfg.clone();
        disabled_otp_cfg.verification_codes = false;
        let disabled_plan = plan_notifications(
            &[otp.clone()],
            &NotificationPlanContext {
                config: &disabled_otp_cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );
        assert!(disabled_plan.alerts.is_empty());

        // High phishing-risk threads never attach a verification code or bypass category filters.
        let mut phish_otp = otp;
        phish_otp.phishing_risk = Some(0.85);
        let phish_plan = plan_notifications(
            &[phish_otp],
            &NotificationPlanContext {
                config: &cfg,
                account_email: "me@example.com",
                already_seen_message_ids: &seen,
                baseline_at: Some(dt(12, 0, 0)),
                now_local: local_time(14, 0),
                is_initial_sync: false,
            },
        );
        assert!(phish_plan.alerts.is_empty());
    }

    #[test]
    fn notification_copy_code_arg_encodes_parses_and_rejects_invalid_inputs() {
        assert_eq!(format_copy_code_action_label("482910"), "Copy 482910");
        assert_eq!(format_copy_code_action_label("X7K-9M2"), "Copy X7K-9M2");
        assert_eq!(format_copy_code_action_label("   "), "Copy code");

        let encoded = encode_notification_copy_code_arg("482910").expect("should encode");
        assert_eq!(encoded, "hearth-notification://copy-code?code=482910");
        assert_eq!(
            parse_notification_copy_code_arg(&encoded).as_deref(),
            Some("482910")
        );

        let args = vec![
            "hearth-mail.exe".to_string(),
            encoded,
        ];
        assert_eq!(
            extract_single_instance_copy_code_arg(&args).as_deref(),
            Some("482910")
        );

        // Rejects non-alphanumeric / injection / empty / wrong-prefix payloads.
        assert!(encode_notification_copy_code_arg("").is_none());
        assert!(encode_notification_copy_code_arg("123 456; rm -rf").is_none());
        assert!(parse_notification_copy_code_arg(
            "hearth-notification://open-thread?thread_id=t-1"
        )
        .is_none());
        assert!(parse_notification_copy_code_arg(
            "hearth-notification://copy-code?code="
        )
        .is_none());
    }
}
