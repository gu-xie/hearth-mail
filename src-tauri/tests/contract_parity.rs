//! Machine-checked Rust <-> TypeScript IPC contract parity tests.
//!
//! Verifies:
//! 1. Every command in `hearth_mail_lib::ALL_COMMAND_NAMES` exists in `src/contracts/commands.ts`
//!    and vice versa (zero drift, zero dead commands).
//! 2. Canonical serialized JSON fields of core Rust wire structs match the corresponding
//!    TypeScript interfaces in `src/contracts/types.ts` and `src/contracts/events.ts`.

use std::collections::BTreeSet;
use std::path::PathBuf;

use chrono::{TimeZone, Utc};
use hearth_core::{
    Account, AppConfig, Calendar, CalendarEvent, Category, EmailAddress, FetchedThread,
    MailProviderKind, Message, NetworkLogEntry, NetworkLogPurpose, OpKind, OpStatus, Operation,
    Space, Thread,
};
use hearth_mail_lib::events::{OpStatusEvent, StorageStatus, SyncProgressEvent, ThreadUpdatedEvent};
use hearth_mail_lib::ALL_COMMAND_NAMES;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri parent")
        .to_path_buf()
}

fn extract_ts_object_string_values(src: &str, const_name: &str) -> BTreeSet<String> {
    let marker = format!("export const {const_name} = {{");
    let start = src
        .find(&marker)
        .unwrap_or_else(|| panic!("could not locate `{marker}`"));
    let rest = &src[start + marker.len()..];
    let end = rest
        .find("} as const;")
        .unwrap_or_else(|| panic!("could not locate closing `}} as const;` for {const_name}"));
    let block = &rest[..end];
    let mut out = BTreeSet::new();
    let mut chars = block.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            let mut val = String::new();
            for next in chars.by_ref() {
                if next == '"' {
                    break;
                }
                val.push(next);
            }
            if !val.is_empty() {
                out.insert(val);
            }
        }
    }
    out
}

fn extract_ts_interface_fields(src: &str, interface_name: &str) -> BTreeSet<String> {
    let marker = format!("export interface {interface_name} {{");
    let start = src
        .find(&marker)
        .unwrap_or_else(|| panic!("could not locate `{marker}`"));
    let rest = &src[start + marker.len()..];
    let mut depth = 1usize;
    let mut end = 0usize;
    for (idx, ch) in rest.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    end = idx;
                    break;
                }
            }
            _ => {}
        }
    }
    assert!(end > 0, "unclosed interface {interface_name}");
    let body = &rest[..end];
    let mut fields = BTreeSet::new();
    let mut brace_depth = 0usize;
    for line in body.lines() {
        let trimmed = line.trim();
        if brace_depth == 0
            && !trimmed.is_empty()
            && !trimmed.starts_with("//")
            && !trimmed.starts_with("/*")
            && !trimmed.starts_with('*')
        {
            if let Some((lhs, _)) = trimmed.split_once(':') {
                let name = lhs.trim().trim_end_matches('?').trim();
                if !name.is_empty()
                    && name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_')
                {
                    fields.insert(name.to_string());
                }
            }
        }
        for ch in trimmed.chars() {
            if ch == '{' {
                brace_depth += 1;
            } else if ch == '}' {
                brace_depth = brace_depth.saturating_sub(1);
            }
        }
    }
    fields
}

fn assert_json_keys_subset_of_ts_interface(
    value: &serde_json::Value,
    ts_src: &str,
    interface_name: &str,
) {
    let ts_fields = extract_ts_interface_fields(ts_src, interface_name);
    let obj = value
        .as_object()
        .unwrap_or_else(|| panic!("{interface_name} did not serialize to JSON object"));
    let rust_keys: BTreeSet<String> = obj.keys().cloned().collect();
    let missing_in_ts: Vec<&String> = rust_keys.difference(&ts_fields).collect();
    assert!(
        missing_in_ts.is_empty(),
        "Rust struct for `{interface_name}` serialized fields missing in TS interface: {missing_in_ts:?}\nRust keys: {rust_keys:?}\nTS fields: {ts_fields:?}"
    );
}

#[test]
fn rust_all_command_names_match_ts_hearth_commands_1_to_1() {
    let commands_ts = std::fs::read_to_string(repo_root().join("src/contracts/commands.ts"))
        .expect("read src/contracts/commands.ts");
    let ts_cmds = extract_ts_object_string_values(&commands_ts, "HEARTH_COMMANDS");
    let rust_cmds: BTreeSet<String> = ALL_COMMAND_NAMES.iter().map(|s| s.to_string()).collect();

    let missing_in_ts: Vec<_> = rust_cmds.difference(&ts_cmds).collect();
    let missing_in_rust: Vec<_> = ts_cmds.difference(&rust_cmds).collect();
    assert!(
        missing_in_ts.is_empty() && missing_in_rust.is_empty(),
        "IPC command mismatch!\nMissing in TS HEARTH_COMMANDS: {missing_in_ts:?}\nMissing in Rust ALL_COMMAND_NAMES: {missing_in_rust:?}"
    );
}

#[test]
fn core_rust_wire_structs_match_typescript_contract_interfaces() {
    let types_ts = std::fs::read_to_string(repo_root().join("src/contracts/types.ts"))
        .expect("read src/contracts/types.ts");
    let events_ts = std::fs::read_to_string(repo_root().join("src/contracts/events.ts"))
        .expect("read src/contracts/events.ts");

    let now = Utc.with_ymd_and_hms(2026, 12, 18, 12, 0, 0).unwrap();

    let account = Account {
        id: "acc-1".into(),
        provider: MailProviderKind::Gmail,
        email: "alex@example.com".into(),
        display_name: Some("Alex".into()),
        avatar_url: None,
        sync_cursor: Some("100".into()),
        last_sync_at: Some(now),
        created_at: now,
        updated_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&account).unwrap(),
        &types_ts,
        "Account",
    );

    let category = Category {
        id: "cat-primary".into(),
        slug: "primary".into(),
        name: "Primary".into(),
        description: Some("Primary mail".into()),
        color: Some("#6a7280".into()),
        icon: None,
        sort_order: 1,
        is_system: true,
        is_hidden: false,
        parent_slug: None,
        kind: hearth_core::CategoryKind::Tab,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&category).unwrap(),
        &types_ts,
        "Category",
    );

    let thread = Thread {
        id: "thr-1".into(),
        account_id: "acc-1".into(),
        provider_thread_id: "pt-1".into(),
        subject: "Quarterly Review".into(),
        snippet: "Looks great".into(),
        participants: vec![EmailAddress {
            name: Some("Alex".into()),
            email: "alex@example.com".into(),
        }],
        category_id: Some("cat-primary".into()),
        sub_category_id: None,
        sub_classification_source: None,
        needs_reply: false,
        needs_reply_source: None,
        is_unread: true,
        is_starred: false,
        is_archived: false,
        is_trashed: false,
        snoozed_until: None,
        last_message_at: now,
        message_count: 1,
        ai_confidence: Some(0.95),
        ai_provider_id: Some("local".into()),
        classification_source: Some("rules".into()),
        label_ids: vec!["INBOX".into()],
        decision_signals: None,
        created_at: now,
        updated_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&thread).unwrap(),
        &types_ts,
        "Thread",
    );

    let message = Message {
        id: "msg-1".into(),
        thread_id: "thr-1".into(),
        account_id: "acc-1".into(),
        provider_message_id: "pm-1".into(),
        from_addr: EmailAddress {
            name: Some("Alex".into()),
            email: "alex@example.com".into(),
        },
        to_addrs: vec![],
        cc_addrs: vec![],
        bcc_addrs: vec![],
        subject: "Quarterly Review".into(),
        snippet: "Looks great".into(),
        body_text: Some("Hello".into()),
        body_html: Some("<p>Hello</p>".into()),
        sent_at: now,
        is_unread: true,
        is_draft: false,
        has_attachments: false,
        headers_json: None,
        label_ids: vec!["INBOX".into()],
        created_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&message).unwrap(),
        &types_ts,
        "Message",
    );

    let fetched = FetchedThread {
        thread: thread.clone(),
        messages: vec![message],
        labels: vec![],
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&fetched).unwrap(),
        &types_ts,
        "FetchedThread",
    );

    let op = Operation {
        id: "op-1".into(),
        account_id: "acc-1".into(),
        thread_id: "thr-1".into(),
        message_id: None,
        kind: OpKind::Archive,
        payload_json: None,
        status: OpStatus::Pending,
        attempts: 0,
        max_attempts: 5,
        last_error: None,
        undo_of_op_id: None,
        available_at: now,
        created_at: now,
        updated_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&op).unwrap(),
        &types_ts,
        "Operation",
    );

    let config = AppConfig::default();
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&config).unwrap(),
        &types_ts,
        "AppConfig",
    );

    let net_log = NetworkLogEntry {
        id: "net-1".into(),
        purpose: NetworkLogPurpose::MailSync,
        provider_id: "gmail".into(),
        method: "GET".into(),
        host: "gmail.googleapis.com".into(),
        path: "/gmail/v1/users/me/threads".into(),
        status_code: Some(200),
        bytes_sent: 0,
        bytes_received: 128,
        duration_ms: 42,
        user_approved: true,
        error: None,
        throttled: false,
        retry_attempt: None,
        repair_count: None,
        created_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&net_log).unwrap(),
        &types_ts,
        "NetworkLogEntry",
    );

    let space = Space {
        id: "sp-1".into(),
        name: "Work".into(),
        color_preset: hearth_core::SpaceColorPreset::Cobalt,
        sort_order: 0,
        account_ids: vec!["acc-1".into()],
        created_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&space).unwrap(),
        &types_ts,
        "Space",
    );

    let cal = Calendar {
        id: "cal-1".into(),
        account_id: Some("acc-1".into()),
        space_id: None,
        provider: hearth_core::CalendarProviderKind::Local,
        provider_calendar_id: None,
        name: "Personal".into(),
        color_preset: hearth_core::SpaceColorPreset::Emerald,
        is_primary: true,
        is_visible: true,
        is_read_only: false,
        is_local_only: true,
        sync_token: None,
        sort_order: 0,
        created_at: now,
        updated_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&cal).unwrap(),
        &types_ts,
        "Calendar",
    );

    let cal_ev = CalendarEvent {
        id: "ev-1".into(),
        calendar_id: "cal-1".into(),
        uid: "uid-1@example.com".into(),
        provider_event_id: None,
        title: "Standup".into(),
        description: "".into(),
        location: None,
        video_url: None,
        start_at: now,
        end_at: now,
        timezone: "UTC".into(),
        is_all_day: false,
        rrule: None,
        status: hearth_core::EventStatus::Confirmed,
        self_rsvp: hearth_core::RsvpStatus::Accepted,
        organizer_email: None,
        organizer_name: None,
        linked_thread_id: None,
        is_timeblock: false,
        attendees: vec![],
        created_at: now,
        updated_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&cal_ev).unwrap(),
        &types_ts,
        "CalendarEvent",
    );

    let storage = StorageStatus::ready(true);
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&storage).unwrap(),
        &types_ts,
        "StorageStatus",
    );

    let sync_ev = SyncProgressEvent {
        account_id: "acc-1".into(),
        phase: "syncing".into(),
        processed: 10,
        total: Some(50),
        done: false,
        updated_at: now,
        error_kind: Some(hearth_core::ProviderErrorKind::ServiceUnavailable),
        retry_after_secs: Some(5),
        retry_at: Some(now),
        error: Some("backend error".into()),
        repair_count: Some(0),
        retrying_silently: true,
        needs_user_action: false,
        action_reason: Some(hearth_mail_lib::events::SyncActionReason::RetryExhausted),
        first_failed_at: Some(now),
        consecutive_failures: Some(1),
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&sync_ev).unwrap(),
        &events_ts,
        "SyncProgressEvent",
    );

    let sync_health = hearth_mail_lib::events::AccountSyncHealth {
        account_id: "acc-1".into(),
        provider: hearth_core::MailProviderKind::Gmail,
        state: hearth_mail_lib::events::AccountSyncHealthState::Retrying,
        needs_user_action: false,
        action_reason: Some(hearth_mail_lib::events::SyncActionReason::RetryExhausted),
        error_kind: Some(hearth_core::ProviderErrorKind::ServiceUnavailable),
        error: Some("HTTP 503".into()),
        first_failed_at: Some(now),
        next_retry_at: Some(now),
        consecutive_failures: 1,
        pending_ops_count: 2,
        updated_at: now,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&sync_health).unwrap(),
        &types_ts,
        "AccountSyncHealth",
    );

    let thread_ev = ThreadUpdatedEvent {
        account_id: "acc-1".into(),
        thread_id: "thr-1".into(),
        category_id: Some("cat-primary".into()),
        reason: "sync".into(),
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&thread_ev).unwrap(),
        &events_ts,
        "ThreadUpdatedEvent",
    );

    let op_ev = OpStatusEvent {
        op_id: "op-1".into(),
        account_id: "acc-1".into(),
        thread_id: "thr-1".into(),
        status: OpStatus::Pending,
        error: Some("connection reset".into()),
        kind: Some(OpKind::Archive),
        error_kind: Some(hearth_core::ProviderErrorKind::Network),
        retry_after_secs: Some(5),
        retry_at: Some(now),
        reverted: false,
        retrying_silently: true,
    };
    assert_json_keys_subset_of_ts_interface(
        &serde_json::to_value(&op_ev).unwrap(),
        &events_ts,
        "OpStatusEvent",
    );
}
