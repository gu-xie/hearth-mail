use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{Duration as ChronoDuration, Utc};
use hearth_core::{
    Account, EmailAddress, FetchedThread, HearthError, Label, MailProvider, MailProviderKind,
    Message, OpKind, Operation, Result, SendResult, SyncResult, Thread, UserInitiatedSend,
};
use uuid::Uuid;

pub const DEMO_PERSONAL_ACCOUNT_ID: &str = "acc-demo-personal";
pub const DEMO_WORK_ACCOUNT_ID: &str = "acc-demo-work";

#[derive(Debug, Clone)]
pub struct FakeSyncDetails {
    pub result: SyncResult,
    pub fetched_threads: Vec<FetchedThread>,
}

/// Synthetic `MailProvider` used when `HEARTH_DEMO_MODE=1` or in integration smoke tests.
///
/// HARD RULE #1: `send_message` requires `UserInitiatedSend::is_user_confirmed() == true`.
/// HARD RULE #2: Uses synthetic accounts, addresses, and messages only — zero real secrets or email.
#[derive(Clone)]
pub struct FakeMailProvider {
    accounts: Vec<Account>,
    threads_by_id: Arc<Mutex<HashMap<String, FetchedThread>>>,
    applied_ops: Arc<Mutex<Vec<(String, OpKind)>>>,
    sent_messages: Arc<Mutex<Vec<SendResult>>>,
}

impl Default for FakeMailProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeMailProvider {
    pub fn new() -> Self {
        let now = Utc::now();
        let accounts = vec![
            Account {
                id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider: MailProviderKind::Gmail,
                email: "alex.morgan@hearth-demo.example".to_string(),
                display_name: Some("Alex Morgan (Personal)".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now - ChronoDuration::days(14),
                updated_at: now,
            },
            Account {
                id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider: MailProviderKind::Gmail,
                email: "alex@northstar-demo.example".to_string(),
                display_name: Some("Alex Morgan (Work)".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now - ChronoDuration::days(14),
                updated_at: now,
            },
        ];

        let mut map = HashMap::new();
        for ft in build_demo_threads(now) {
            map.insert(ft.thread.id.clone(), ft);
        }

        Self {
            accounts,
            threads_by_id: Arc::new(Mutex::new(map)),
            applied_ops: Arc::new(Mutex::new(Vec::new())),
            sent_messages: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn demo_accounts(&self) -> Vec<Account> {
        self.accounts.clone()
    }

    pub fn sync_detailed(&self, account: &Account) -> Result<FakeSyncDetails> {
        let guard = self
            .threads_by_id
            .lock()
            .map_err(|_| HearthError::Config("fake provider lock poisoned".to_string()))?;

        let mut fetched_threads: Vec<FetchedThread> = guard
            .values()
            .filter(|ft| ft.thread.account_id == account.id)
            .cloned()
            .collect();
        fetched_threads.sort_by_key(|a| std::cmp::Reverse(a.thread.last_message_at));

        let messages_upserted: usize = fetched_threads.iter().map(|t| t.messages.len()).sum();
        let result = SyncResult {
            account_id: account.id.clone(),
            new_sync_cursor: Some(format!("demo-cursor-{}", Utc::now().timestamp())),
            threads_upserted: fetched_threads.len(),
            messages_upserted,
            synced_at: Utc::now(),
        };

        Ok(FakeSyncDetails {
            result,
            fetched_threads,
        })
    }

    pub fn applied_ops(&self) -> Vec<(String, OpKind)> {
        self.applied_ops
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn sent_count(&self) -> usize {
        self.sent_messages.lock().map(|g| g.len()).unwrap_or(0)
    }
}

#[async_trait]
impl MailProvider for FakeMailProvider {
    fn id(&self) -> &str {
        "fake-demo"
    }

    fn kind(&self) -> MailProviderKind {
        MailProviderKind::Gmail
    }

    async fn sync(&self, account: &Account) -> Result<SyncResult> {
        Ok(self.sync_detailed(account)?.result)
    }

    async fn fetch_thread(
        &self,
        account: &Account,
        provider_thread_id: &str,
    ) -> Result<FetchedThread> {
        let guard = self
            .threads_by_id
            .lock()
            .map_err(|_| HearthError::Config("fake provider lock poisoned".to_string()))?;

        guard
            .values()
            .find(|ft| {
                ft.thread.account_id == account.id
                    && (ft.thread.provider_thread_id == provider_thread_id
                        || ft.thread.id == provider_thread_id)
            })
            .cloned()
            .ok_or_else(|| {
                HearthError::NotFound(format!("demo thread '{provider_thread_id}' not found"))
            })
    }

    async fn apply_op(&self, account: &Account, op: &Operation) -> Result<()> {
        let mut guard = self
            .threads_by_id
            .lock()
            .map_err(|_| HearthError::Config("fake provider lock poisoned".to_string()))?;

        if let Some(ft) = guard
            .values_mut()
            .find(|ft| ft.thread.account_id == account.id && ft.thread.id == op.thread_id)
        {
            match op.kind {
                OpKind::Archive => ft.thread.is_archived = true,
                OpKind::Unarchive => ft.thread.is_archived = false,
                OpKind::MarkRead => ft.thread.is_unread = false,
                OpKind::MarkUnread => ft.thread.is_unread = true,
                OpKind::Star => ft.thread.is_starred = true,
                OpKind::Unstar => ft.thread.is_starred = false,
                OpKind::Trash => ft.thread.is_trashed = true,
                OpKind::Untrash => ft.thread.is_trashed = false,
                OpKind::Snooze => ft.thread.is_archived = true,
                OpKind::Unsnooze => {
                    ft.thread.is_archived = false;
                    ft.thread.snoozed_until = None;
                }
                OpKind::MoveCategory => {
                    if let Some(cat) = op
                        .payload_json
                        .as_ref()
                        .and_then(|v| v.get("category_id"))
                        .and_then(|v| v.as_str())
                    {
                        ft.thread.category_id = Some(cat.to_string());
                    }
                }
                OpKind::ApplyLabel | OpKind::RemoveLabel => {}
                OpKind::MarkSpam => {
                    ft.thread.category_id = Some(hearth_core::types::SPAM_CATEGORY_ID.to_string());
                    ft.thread.is_archived = false;
                    ft.thread.label_ids.retain(|l| l != "INBOX");
                    if !ft
                        .thread
                        .label_ids
                        .iter()
                        .any(|l| l == hearth_core::types::GMAIL_SPAM_LABEL)
                    {
                        ft.thread
                            .label_ids
                            .push(hearth_core::types::GMAIL_SPAM_LABEL.to_string());
                    }
                }
                OpKind::UnmarkSpam => {
                    let restored = op
                        .payload_json
                        .as_ref()
                        .and_then(|v| v.get("category_id"))
                        .and_then(|v| v.as_str())
                        .filter(|c| !hearth_core::types::is_spam_category_ref(c))
                        .map(ToString::to_string);
                    ft.thread.category_id = restored;
                    ft.thread.is_archived = false;
                    ft.thread
                        .label_ids
                        .retain(|l| l != hearth_core::types::GMAIL_SPAM_LABEL);
                    if !ft.thread.label_ids.iter().any(|l| l == "INBOX") {
                        ft.thread.label_ids.push("INBOX".to_string());
                    }
                }
            }
            ft.thread.updated_at = Utc::now();
        }

        if let Ok(mut ops) = self.applied_ops.lock() {
            ops.push((op.id.clone(), op.kind.clone()));
        }
        Ok(())
    }

    async fn send_message(
        &self,
        _account: &Account,
        req: &UserInitiatedSend,
    ) -> Result<SendResult> {
        if !req.is_user_confirmed() {
            return Err(HearthError::ExplicitSendConfirmationRequired);
        }
        let result = SendResult {
            provider_message_id: format!("demo-sent-msg-{}", Uuid::new_v4()),
            provider_thread_id: req
                .thread_id
                .clone()
                .unwrap_or_else(|| format!("demo-sent-thr-{}", Uuid::new_v4())),
            sent_at: Utc::now(),
        };
        if let Ok(mut sent) = self.sent_messages.lock() {
            sent.push(result.clone());
        }
        Ok(result)
    }
}

fn addr(name: &str, email: &str) -> EmailAddress {
    EmailAddress {
        name: Some(name.to_string()),
        email: email.to_string(),
    }
}

fn build_demo_threads(now: chrono::DateTime<Utc>) -> Vec<FetchedThread> {
    let personal_me = addr("Alex Morgan", "alex.morgan@hearth-demo.example");
    let work_me = addr("Alex Morgan", "alex@northstar-demo.example");
    let empty_labels: Vec<Label> = Vec::new();

    vec![
        FetchedThread {
            thread: Thread {
                id: "thr-demo-1".to_string(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-demo-1".to_string(),
                subject: "Q4 Architecture Review — Sync Latency Budget".to_string(),
                snippet: "Can you confirm whether the 150ms SQLite target holds for multi-account sync?".to_string(),
                participants: vec![
                    addr("Maya Lin", "maya.lin@northstar-demo.example"),
                    work_me.clone(),
                ],
                category_id: Some("cat-needs-reply".to_string()),
                is_unread: true,
                is_starred: true,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::minutes(12),
                message_count: 2,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string(), "STARRED".to_string()],
                ai_confidence: Some(0.93),
                ai_provider_id: Some("local".to_string()),
                created_at: now - ChronoDuration::hours(3),
                updated_at: now - ChronoDuration::minutes(12),
            },
            messages: vec![
                Message {
                    id: "msg-demo-1a".to_string(),
                    thread_id: "thr-demo-1".to_string(),
                    account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                    provider_message_id: "p-msg-1a".to_string(),
                    from_addr: addr("Maya Lin", "maya.lin@northstar-demo.example"),
                    to_addrs: vec![work_me.clone()],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: "Q4 Architecture Review — Sync Latency Budget".to_string(),
                    snippet: "Sharing the draft targets before Thursday's engineering sync.".to_string(),
                    body_text: Some(
                        "Hi Alex,\n\nSharing the draft latency targets before Thursday's engineering sync. We want p95 thread open under 30ms and background delta sync non-blocking.\n\nBest,\nMaya".to_string(),
                    ),
                    body_html: None,
                    sent_at: now - ChronoDuration::hours(3),
                    is_unread: false,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec!["INBOX".to_string()],
                    created_at: now - ChronoDuration::hours(3),
                },
                Message {
                    id: "msg-demo-1b".to_string(),
                    thread_id: "thr-demo-1".to_string(),
                    account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                    provider_message_id: "p-msg-1b".to_string(),
                    from_addr: addr("Maya Lin", "maya.lin@northstar-demo.example"),
                    to_addrs: vec![work_me.clone()],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: "Re: Q4 Architecture Review — Sync Latency Budget".to_string(),
                    snippet: "Can you confirm whether the 150ms SQLite target holds for multi-account sync?".to_string(),
                    body_text: Some(
                        "Quick follow-up: can you confirm whether the 150ms SQLite target holds when two Gmail accounts sync concurrently?\n\nThanks,\nMaya".to_string(),
                    ),
                    body_html: None,
                    sent_at: now - ChronoDuration::minutes(12),
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
                    created_at: now - ChronoDuration::minutes(12),
                },
            ],
            labels: empty_labels.clone(),
        },
        FetchedThread {
            thread: Thread {
                id: "thr-demo-2".to_string(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-demo-2".to_string(),
                subject: "Release Sign-Off: Mac Build v0.1.0 Checklist".to_string(),
                snippet: "Notarization dry-run passed; only the final Dock icon asset verification remains.".to_string(),
                participants: vec![
                    addr("Devon Park", "devon.park@northstar-demo.example"),
                    work_me.clone(),
                ],
                category_id: Some("cat-important".to_string()),
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::minutes(48),
                message_count: 1,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
                ai_confidence: Some(0.95),
                ai_provider_id: Some("local".to_string()),
                created_at: now - ChronoDuration::minutes(48),
                updated_at: now - ChronoDuration::minutes(48),
            },
            messages: vec![Message {
                id: "msg-demo-2a".to_string(),
                thread_id: "thr-demo-2".to_string(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_message_id: "p-msg-2a".to_string(),
                from_addr: addr("Devon Park", "devon.park@northstar-demo.example"),
                to_addrs: vec![work_me.clone()],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Release Sign-Off: Mac Build v0.1.0 Checklist".to_string(),
                snippet: "Notarization dry-run passed; only the final Dock icon asset verification remains.".to_string(),
                body_text: Some(
                    "Team,\n\nThe macOS release bundle passed our local verification checks:\n- Keychain secret storage only\n- No telemetry endpoints\n- Every remote HTTP call logged to network_log\n\nPlease review the final app bundle before Friday.\n\n— Devon".to_string(),
                ),
                body_html: None,
                sent_at: now - ChronoDuration::minutes(48),
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
                created_at: now - ChronoDuration::minutes(48),
            }],
            labels: empty_labels.clone(),
        },
        FetchedThread {
            thread: Thread {
                id: "thr-demo-3".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-demo-3".to_string(),
                subject: "Receipt: Cedar Ridge Roasters Order #4821".to_string(),
                snippet: "Total charged: $28.50 — Single-origin beans shipped via Ground.".to_string(),
                participants: vec![
                    addr("Cedar Ridge Billing", "billing@cedarridge-demo.example"),
                    personal_me.clone(),
                ],
                category_id: Some("cat-receipts".to_string()),
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::hours(2),
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: Some(0.98),
                ai_provider_id: Some("local".to_string()),
                created_at: now - ChronoDuration::hours(2),
                updated_at: now - ChronoDuration::hours(2),
            },
            messages: vec![Message {
                id: "msg-demo-3a".to_string(),
                thread_id: "thr-demo-3".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider_message_id: "p-demo-3a".to_string(),
                from_addr: addr("Cedar Ridge Billing", "billing@cedarridge-demo.example"),
                to_addrs: vec![personal_me.clone()],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Receipt: Cedar Ridge Roasters Order #4821".to_string(),
                snippet: "Total charged: $28.50 — Single-origin beans shipped via Ground.".to_string(),
                body_text: Some(
                    "Thank you for your order #4821.\n\nItems:\n- 2x Whole Bean Roast (12oz): $28.50\nShipping: Free\nTotal: $28.50".to_string(),
                ),
                body_html: Some(
                    "<p>Thank you for your order <strong>#4821</strong>.</p><ul><li>2x Whole Bean Roast (12oz): $28.50</li><li>Total: <strong>$28.50</strong></li></ul>".to_string(),
                ),
                sent_at: now - ChronoDuration::hours(2),
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now - ChronoDuration::hours(2),
            }],
            labels: empty_labels.clone(),
        },
        FetchedThread {
            thread: Thread {
                id: "thr-demo-4".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-demo-4".to_string(),
                subject: "Local-First Weekly #112: Fast SQLite & Zero-Cloud AI".to_string(),
                snippet: "This week: keeping user data on your Mac, deterministic ops queues, and clean keyboard triage.".to_string(),
                participants: vec![
                    addr("Local-First Weekly", "digest@localfirst-demo.example"),
                    personal_me.clone(),
                ],
                category_id: Some("cat-newsletters".to_string()),
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::hours(5),
                message_count: 1,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
                ai_confidence: Some(0.91),
                ai_provider_id: Some("local".to_string()),
                created_at: now - ChronoDuration::hours(5),
                updated_at: now - ChronoDuration::hours(5),
            },
            messages: vec![Message {
                id: "msg-demo-4a".to_string(),
                thread_id: "thr-demo-4".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider_message_id: "p-msg-4a".to_string(),
                from_addr: addr("Local-First Weekly", "digest@localfirst-demo.example"),
                to_addrs: vec![personal_me.clone()],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Local-First Weekly #112: Fast SQLite & Zero-Cloud AI".to_string(),
                snippet: "This week: keeping user data on your Mac, deterministic ops queues, and clean keyboard triage.".to_string(),
                body_text: Some(
                    "Local-First Weekly #112\n\n1. Optimistic UI updates backed by SQLite WAL\n2. Verifiable network logs so users always know what leaves their device\n3. Why keyboard-first triage still wins.".to_string(),
                ),
                body_html: None,
                sent_at: now - ChronoDuration::hours(5),
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string()],
                created_at: now - ChronoDuration::hours(5),
            }],
            labels: empty_labels.clone(),
        },
        FetchedThread {
            thread: Thread {
                id: "thr-demo-5".to_string(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-demo-5".to_string(),
                subject: "[CI] hearth-mail workspace suite passed (148 checks)".to_string(),
                snippet: "All workspace unit and integration checks completed cleanly on macOS arm64.".to_string(),
                participants: vec![
                    addr("Build Runner", "ci@northstar-demo.example"),
                    work_me.clone(),
                ],
                category_id: Some("cat-notifications".to_string()),
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::hours(7),
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: Some(0.96),
                ai_provider_id: Some("local".to_string()),
                created_at: now - ChronoDuration::hours(7),
                updated_at: now - ChronoDuration::hours(7),
            },
            messages: vec![Message {
                id: "msg-demo-5a".to_string(),
                thread_id: "thr-demo-5".to_string(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                provider_message_id: "p-msg-5a".to_string(),
                from_addr: addr("Build Runner", "ci@northstar-demo.example"),
                to_addrs: vec![work_me],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "[CI] hearth-mail workspace suite passed (148 checks)".to_string(),
                snippet: "All workspace unit and integration checks completed cleanly on macOS arm64.".to_string(),
                body_text: Some(
                    "Build #904 passed on macos-arm64.\nDuration: 18s\nArtifacts: Hearth Mail.app".to_string(),
                ),
                body_html: None,
                sent_at: now - ChronoDuration::hours(7),
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now - ChronoDuration::hours(7),
            }],
            labels: empty_labels.clone(),
        },
        FetchedThread {
            thread: Thread {
                id: "thr-demo-6".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider_thread_id: "p-demo-6".to_string(),
                subject: "Saturday trailhead meetup time?".to_string(),
                snippet: "Are we still aiming for 8:30 AM at the north parking lot?".to_string(),
                participants: vec![
                    addr("Samira Patel", "samira@hearth-demo.example"),
                    personal_me.clone(),
                ],
                category_id: Some("cat-needs-reply".to_string()),
                is_unread: true,
                is_starred: true,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::hours(9),
                message_count: 1,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string(), "STARRED".to_string()],
                ai_confidence: Some(0.89),
                ai_provider_id: Some("local".to_string()),
                created_at: now - ChronoDuration::hours(9),
                updated_at: now - ChronoDuration::hours(9),
            },
            messages: vec![Message {
                id: "msg-demo-6a".to_string(),
                thread_id: "thr-demo-6".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                provider_message_id: "p-msg-6a".to_string(),
                from_addr: addr("Samira Patel", "samira@hearth-demo.example"),
                to_addrs: vec![personal_me],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Saturday trailhead meetup time?".to_string(),
                snippet: "Are we still aiming for 8:30 AM at the north parking lot?".to_string(),
                body_text: Some(
                    "Hey Alex!\n\nAre we still aiming for 8:30 AM at the north parking lot on Saturday? Let me know if I should bring extra thermoses.\n\n— Samira".to_string(),
                ),
                body_html: None,
                sent_at: now - ChronoDuration::hours(9),
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), "UNREAD".to_string(), "STARRED".to_string()],
                created_at: now - ChronoDuration::hours(9),
            }],
            labels: empty_labels,
        },
    ]
}
