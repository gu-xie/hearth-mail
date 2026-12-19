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

/// In-memory attachment or inline image part stored on a [`FakeGmailDraft`] in demo mode.
#[derive(Clone)]
pub struct FakeGmailDraftAttachment {
    pub part_id: String,
    pub filename: String,
    pub mime_type: String,
    pub is_inline: bool,
    pub content_id: Option<String>,
    pub bytes: Vec<u8>,
}

impl std::fmt::Debug for FakeGmailDraftAttachment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeGmailDraftAttachment")
            .field("part_id", &self.part_id)
            .field("filename", &self.filename)
            .field("mime_type", &self.mime_type)
            .field("is_inline", &self.is_inline)
            .field("content_id", &self.content_id)
            .field("bytes_len", &self.bytes.len())
            .finish()
    }
}

/// In-memory Gmail draft record used by `HEARTH_DEMO_MODE=1` with zero network requests.
#[derive(Debug, Clone)]
pub struct FakeGmailDraft {
    pub account_id: String,
    pub draft_id: String,
    pub message_id: String,
    pub thread_id: Option<String>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub body_text: String,
    pub body_html: Option<String>,
    pub updated_at_ms: i64,
    pub attachments: Vec<FakeGmailDraftAttachment>,
}

/// Input payload for creating or updating a [`FakeGmailDraft`] in demo mode.
#[derive(Debug, Clone)]
pub struct FakeGmailDraftInput {
    pub thread_id: Option<String>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub body_text: String,
    pub body_html: Option<String>,
    pub attachments: Vec<FakeGmailDraftAttachment>,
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
    sent_requests: Arc<Mutex<Vec<UserInitiatedSend>>>,
    next_send_error: Arc<Mutex<Option<HearthError>>>,
    drafts_by_key: Arc<Mutex<HashMap<(String, String), FakeGmailDraft>>>,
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
            sent_requests: Arc::new(Mutex::new(Vec::new())),
            next_send_error: Arc::new(Mutex::new(None)),
            drafts_by_key: Arc::new(Mutex::new(HashMap::new())),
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

    pub fn clear_applied_ops(&self) {
        if let Ok(mut ops) = self.applied_ops.lock() {
            ops.clear();
        }
    }

    pub fn sent_count(&self) -> usize {
        self.sent_messages.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn sent_requests(&self) -> Vec<UserInitiatedSend> {
        self.sent_requests
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn set_next_send_error(&self, err: Option<HearthError>) {
        if let Ok(mut guard) = self.next_send_error.lock() {
            *guard = err;
        }
    }

    pub fn list_drafts(&self, account_id: &str) -> Vec<FakeGmailDraft> {
        let mut items: Vec<FakeGmailDraft> = self
            .drafts_by_key
            .lock()
            .map(|g| {
                g.values()
                    .filter(|d| d.account_id == account_id)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        items.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then_with(|| a.draft_id.cmp(&b.draft_id))
        });
        items
    }

    pub fn get_draft(&self, account_id: &str, draft_id: &str) -> Option<FakeGmailDraft> {
        self.drafts_by_key
            .lock()
            .ok()
            .and_then(|g| g.get(&(account_id.to_string(), draft_id.to_string())).cloned())
    }

    pub fn seed_draft(&self, draft: FakeGmailDraft) {
        if let Ok(mut guard) = self.drafts_by_key.lock() {
            guard.insert(
                (draft.account_id.clone(), draft.draft_id.clone()),
                draft,
            );
        }
    }

    pub fn create_draft(&self, account_id: &str, input: FakeGmailDraftInput) -> FakeGmailDraft {
        let draft_id = format!("demo-draft-{}", Uuid::new_v4());
        let message_id = format!("demo-draft-msg-{}", Uuid::new_v4());
        let draft = FakeGmailDraft {
            account_id: account_id.to_string(),
            draft_id: draft_id.clone(),
            message_id,
            thread_id: input.thread_id,
            to: input.to,
            cc: input.cc,
            bcc: input.bcc,
            subject: input.subject,
            in_reply_to: input.in_reply_to,
            references: input.references,
            body_text: input.body_text,
            body_html: input.body_html,
            updated_at_ms: Utc::now().timestamp_millis(),
            attachments: input.attachments,
        };
        if let Ok(mut guard) = self.drafts_by_key.lock() {
            guard.insert((account_id.to_string(), draft_id), draft.clone());
        }
        draft
    }

    pub fn update_draft(
        &self,
        account_id: &str,
        draft_id: &str,
        input: FakeGmailDraftInput,
    ) -> Option<FakeGmailDraft> {
        let mut guard = self.drafts_by_key.lock().ok()?;
        let key = (account_id.to_string(), draft_id.to_string());
        if !guard.contains_key(&key) {
            return None;
        }
        let updated = FakeGmailDraft {
            account_id: account_id.to_string(),
            draft_id: draft_id.to_string(),
            message_id: format!("demo-draft-msg-{}", Uuid::new_v4()),
            thread_id: input.thread_id,
            to: input.to,
            cc: input.cc,
            bcc: input.bcc,
            subject: input.subject,
            in_reply_to: input.in_reply_to,
            references: input.references,
            body_text: input.body_text,
            body_html: input.body_html,
            updated_at_ms: Utc::now().timestamp_millis(),
            attachments: input.attachments,
        };
        guard.insert(key, updated.clone());
        Some(updated)
    }

    pub fn delete_draft(&self, account_id: &str, draft_id: &str) -> bool {
        if let Ok(mut guard) = self.drafts_by_key.lock() {
            guard.remove(&(account_id.to_string(), draft_id.to_string()));
        }
        true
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
                        ft.thread.classification_source =
                            Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL.to_string());
                    }
                }
                OpKind::SetNeedsReply => {
                    if let Some(flag) = op
                        .payload_json
                        .as_ref()
                        .and_then(|v| v.get("needs_reply"))
                        .and_then(|v| v.as_bool())
                    {
                        ft.thread.needs_reply = flag;
                        ft.thread.needs_reply_source =
                            Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL.to_string());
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
        if let Ok(mut guard) = self.next_send_error.lock() {
            if let Some(err) = guard.take() {
                return Err(err);
            }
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
        if let Ok(mut reqs) = self.sent_requests.lock() {
            reqs.push(req.clone());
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

#[allow(clippy::too_many_arguments)]
fn make_single_demo_thread(
    id: &str,
    account_id: &str,
    from: EmailAddress,
    to: EmailAddress,
    subject: &str,
    snippet: &str,
    body_text: &str,
    body_html: Option<&str>,
    category_id: &str,
    classification_source: &str,
    sub_category_id: Option<&str>,
    sub_classification_source: Option<&str>,
    needs_reply: bool,
    needs_reply_source: Option<&str>,
    provider_id: &str,
    is_unread: bool,
    is_starred: bool,
    label_ids: Vec<&str>,
    headers_json: Option<serde_json::Value>,
    ts: chrono::DateTime<Utc>,
) -> FetchedThread {
    let labels_vec: Vec<String> = label_ids.into_iter().map(ToString::to_string).collect();
    FetchedThread {
        thread: Thread {
            id: id.to_string(),
            account_id: account_id.to_string(),
            provider_thread_id: format!("p-{id}"),
            subject: subject.to_string(),
            snippet: snippet.to_string(),
            participants: vec![from.clone(), to.clone()],
            category_id: Some(category_id.to_string()),
            sub_category_id: sub_category_id.map(ToString::to_string),
            sub_classification_source: sub_classification_source.map(ToString::to_string),
            needs_reply,
            needs_reply_source: needs_reply_source.map(ToString::to_string),
            is_unread,
            is_starred,
            is_archived: false,
            is_trashed: false,
            snoozed_until: None,
            last_message_at: ts,
            message_count: 1,
            label_ids: labels_vec.clone(),
            ai_confidence: Some(1.0),
            ai_provider_id: Some(provider_id.to_string()),
            classification_source: Some(classification_source.to_string()),
            decision_signals: None,
            created_at: ts,
            updated_at: ts,
        },
        messages: vec![Message {
            id: format!("msg-{id}a"),
            thread_id: id.to_string(),
            account_id: account_id.to_string(),
            provider_message_id: format!("p-msg-{id}a"),
            from_addr: from,
            to_addrs: vec![to],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: subject.to_string(),
            snippet: snippet.to_string(),
            body_text: Some(body_text.to_string()),
            body_html: body_html.map(ToString::to_string),
            sent_at: ts,
            is_unread,
            is_draft: false,
            has_attachments: false,
            headers_json,
            label_ids: labels_vec,
            created_at: ts,
        }],
        labels: Vec::new(),
    }
}

fn build_demo_threads(now: chrono::DateTime<Utc>) -> Vec<FetchedThread> {
    let personal_me = addr("Alex Morgan", "alex.morgan@hearth-demo.example");
    let work_me = addr("Alex Morgan", "alex@northstar-demo.example");
    let empty_labels: Vec<Label> = Vec::new();

    let mut threads = vec![
        // 1. Primary + Needs Reply (human direct question — Work, kept newest on work account for smoke/tests)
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
                category_id: Some("cat-primary".to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: true,
                needs_reply_source: Some("rule".to_string()),
                is_unread: true,
                is_starred: true,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::minutes(12),
                message_count: 2,
                label_ids: vec![
                    "INBOX".to_string(),
                    "UNREAD".to_string(),
                    "STARRED".to_string(),
                    "CATEGORY_PERSONAL".to_string(),
                ],
                ai_confidence: Some(1.0),
                ai_provider_id: Some("gmail".to_string()),
                classification_source: Some("gmail_category".to_string()),
                decision_signals: None,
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
                    label_ids: vec!["INBOX".to_string(), "CATEGORY_PERSONAL".to_string()],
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
                    label_ids: vec![
                        "INBOX".to_string(),
                        "UNREAD".to_string(),
                        "CATEGORY_PERSONAL".to_string(),
                    ],
                    created_at: now - ChronoDuration::minutes(12),
                },
            ],
            labels: empty_labels,
        },
        // 2. Updates > Notifications (bulk e-signature request — bulk guard keeps needs_reply = false)
        make_single_demo_thread(
            "thr-demo-esign-req",
            DEMO_WORK_ACCOUNT_ID,
            addr("DocuSign", "dse@docusign.net"),
            work_me.clone(),
            "Please sign: Synthetic Vendor NDA 2026",
            "Northstar Ops sent you a document to review and sign.",
            "Please review and sign the Synthetic Vendor NDA 2026 document before Friday.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-notifications"),
            Some("rule"),
            false,
            None,
            "rules",
            true,
            false,
            vec!["INBOX", "UNREAD", "CATEGORY_UPDATES"],
            Some(serde_json::json!({ "List-Unsubscribe": "<mailto:unsub@docusign.net>" })),
            now - ChronoDuration::minutes(28),
        ),
        // 3. Updates > Notifications (e-signature completed notice — NOT Needs Reply)
        make_single_demo_thread(
            "thr-demo-esign-done",
            DEMO_WORK_ACCOUNT_ID,
            addr("DocuSign", "dse@docusign.net"),
            work_me.clone(),
            "Completed: Synthetic Vendor NDA 2026 — everyone has signed",
            "All parties have finished signing the document.",
            "Your document Synthetic Vendor NDA 2026 is completed and signed by all parties. No action is needed.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-notifications"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            Some(serde_json::json!({ "List-Unsubscribe": "<mailto:unsub@docusign.net>" })),
            now - ChronoDuration::minutes(45),
        ),
        // 4. Updates > Notifications (bulk Swappa buyer comment — bulk guard keeps needs_reply = false)
        make_single_demo_thread(
            "thr-demo-swappa-comment",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Swappa", "noreply@swappa.com"),
            personal_me.clone(),
            "New comment on your listing #SYN-4021",
            "Buyer asked whether the original USB-C cable and box are included.",
            "A buyer left a new comment on your Swappa listing #SYN-4021: Does it include the original box and cable?",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-notifications"),
            Some("rule"),
            false,
            None,
            "rules",
            true,
            false,
            vec!["INBOX", "UNREAD", "CATEGORY_UPDATES"],
            Some(serde_json::json!({ "List-Unsubscribe": "<mailto:unsub@swappa.com>" })),
            now - ChronoDuration::minutes(55),
        ),
        // 5. Updates > Notifications (non-comment Swappa mail — bulk guard keeps needs_reply = false)
        make_single_demo_thread(
            "thr-demo-swappa-notice",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Swappa", "noreply@swappa.com"),
            personal_me.clone(),
            "Your Swappa weekly market price summary",
            "Average resale prices for laptops shifted 2% this week.",
            "Here is your automated weekly market price summary on Swappa.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-notifications"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            Some(serde_json::json!({ "List-Unsubscribe": "<mailto:unsub@swappa.com>" })),
            now - ChronoDuration::hours(1),
        ),
        // 6. Updates > Receipts (order receipt)
        make_single_demo_thread(
            "thr-demo-3",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Cedar Ridge Billing", "billing@cedarridge-demo.example"),
            personal_me.clone(),
            "Receipt: Cedar Ridge Roasters Order #4821",
            "Total charged: $28.50 — Single-origin beans shipped via Ground.",
            "Thank you for your order #4821.\n\nItems:\n- 2x Whole Bean Roast (12oz): $28.50\nShipping: Free\nTotal: $28.50",
            Some("<p>Thank you for your order <strong>#4821</strong>.</p><ul><li>2x Whole Bean Roast (12oz): $28.50</li><li>Total: <strong>$28.50</strong></li></ul>"),
            "cat-updates",
            "gmail_category",
            Some("cat-receipts"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            None,
            now - ChronoDuration::hours(2),
        ),
        // 7. Updates > Receipts (refund / cancellation)
        make_single_demo_thread(
            "thr-demo-receipt-refund",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("CloudNotes Billing", "billing@cloudnotes-demo.example"),
            personal_me.clone(),
            "Your refund of $19.00 has been processed",
            "Your subscription cancellation is confirmed and $19.00 was refunded.",
            "We have processed your refund of $19.00 for invoice #CN-7741 following your subscription cancellation.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-receipts"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            None,
            now - ChronoDuration::hours(3),
        ),
        // 8. Updates > Shipping (USPS Informed Delivery)
        make_single_demo_thread(
            "thr-demo-shipping-usps",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("USPS Informed Delivery", "informeddelivery@usps.com"),
            personal_me.clone(),
            "USPS Informed Delivery: Out for delivery today",
            "1 package expected to arrive by 6:00 PM today.",
            "USPS Informed Delivery Daily Digest: 1 package is out for delivery today. Tracking #9400111899223344556677.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-shipping"),
            Some("rule"),
            false,
            None,
            "rules",
            true,
            false,
            vec!["INBOX", "UNREAD", "CATEGORY_UPDATES"],
            Some(serde_json::json!({ "Precedence": "bulk" })),
            now - ChronoDuration::hours(3) - ChronoDuration::minutes(15),
        ),
        // 9. Updates > Shipping (UPS shipped)
        make_single_demo_thread(
            "thr-demo-shipping-ups",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("UPS Quantum View", "pkginfo@ups.com"),
            personal_me.clone(),
            "Your package has shipped — Tracking #1Z999AA10123456784",
            "Scheduled delivery: Thursday by end of day.",
            "Your package from Cedar Ridge Roasters has shipped via UPS Ground. Tracking number: 1Z999AA10123456784.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-shipping"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            Some(serde_json::json!({ "Precedence": "bulk" })),
            now - ChronoDuration::hours(4),
        ),
        // 10. Updates > Security (2FA / login alert)
        make_single_demo_thread(
            "thr-demo-security-1",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Account Security", "no-reply@accounts-demo.example"),
            personal_me.clone(),
            "Security alert: New sign-in on MacBook Pro — verification code 482910",
            "Use verification code 482910 to confirm your new sign-in.",
            "We noticed a new sign-in on MacBook Pro. Your one-time verification code is 482910. If this wasn't you, reset your password.",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-security"),
            Some("rule"),
            false,
            None,
            "rules",
            true,
            false,
            vec!["INBOX", "UNREAD", "CATEGORY_UPDATES"],
            None,
            now - ChronoDuration::hours(4) - ChronoDuration::minutes(20),
        ),
        // 11. Promotions (newsletter folded into Promotions per #112)
        make_single_demo_thread(
            "thr-demo-4",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Local-First Weekly", "digest@localfirst-demo.example"),
            personal_me.clone(),
            "Local-First Weekly #112: Fast SQLite & Zero-Cloud AI",
            "This week: keeping user data on your Mac, deterministic ops queues, and clean keyboard triage.",
            "Local-First Weekly #112\n\n1. Optimistic UI updates backed by SQLite WAL\n2. Verifiable network logs so users always know what leaves their device\n3. Why keyboard-first triage still wins.",
            None,
            "cat-promotions",
            "gmail_category",
            None,
            None,
            false,
            None,
            "gmail",
            true,
            false,
            vec!["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
            Some(serde_json::json!({
                "List-Unsubscribe": "<mailto:unsub@localfirst-demo.example>",
                "List-Id": "<weekly.localfirst-demo.example>"
            })),
            now - ChronoDuration::hours(5),
        ),
        // 12. Promotions (sales offer)
        make_single_demo_thread(
            "thr-demo-promo-1",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Outdoor Gear Deals", "deals@outdoorgear-demo.example"),
            personal_me.clone(),
            "Flash Sale: 30% off weekend packs — limited time offer",
            "Use code TRAIL30 at checkout before midnight Sunday.",
            "Shop our seasonal flash sale and save 30% off all weekend packs. Limited time offer ends Sunday.",
            None,
            "cat-promotions",
            "gmail_category",
            None,
            None,
            false,
            None,
            "gmail",
            false,
            false,
            vec!["INBOX", "CATEGORY_PROMOTIONS"],
            Some(serde_json::json!({
                "List-Unsubscribe": "<mailto:unsub@outdoorgear-demo.example>",
                "Precedence": "bulk"
            })),
            now - ChronoDuration::hours(5) - ChronoDuration::minutes(30),
        ),
        // 13. Social (LinkedIn)
        make_single_demo_thread(
            "thr-demo-social-linkedin",
            DEMO_WORK_ACCOUNT_ID,
            addr("LinkedIn", "messages-noreply@linkedin.com"),
            work_me.clone(),
            "Jordan Lee invited you to connect on LinkedIn",
            "Jordan Lee (Staff Engineer at Synthetic Labs) wants to connect.",
            "Jordan Lee invited you to join their professional network on LinkedIn.",
            None,
            "cat-social",
            "gmail_category",
            None,
            None,
            false,
            None,
            "gmail",
            false,
            false,
            vec!["INBOX", "CATEGORY_SOCIAL"],
            Some(serde_json::json!({ "List-Unsubscribe": "<mailto:unsub@linkedin.com>" })),
            now - ChronoDuration::hours(6),
        ),
        // 14. Social (Reddit)
        make_single_demo_thread(
            "thr-demo-social-reddit",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Reddit", "noreply@redditmail.com"),
            personal_me.clone(),
            "Popular in r/rust: Zero-copy SQLite tips",
            "Top community threads from subreddits you follow.",
            "Here are today's popular discussions in r/rust and r/localfirst on Reddit.",
            None,
            "cat-social",
            "gmail_category",
            None,
            None,
            false,
            None,
            "gmail",
            false,
            false,
            vec!["INBOX", "CATEGORY_SOCIAL"],
            Some(serde_json::json!({
                "List-Unsubscribe": "<mailto:unsub@redditmail.com>",
                "Precedence": "bulk"
            })),
            now - ChronoDuration::hours(6) - ChronoDuration::minutes(20),
        ),
        // 15. Forums (mailing list thread — covers CATEGORY_FORUMS)
        make_single_demo_thread(
            "thr-demo-forum-1",
            DEMO_WORK_ACCOUNT_ID,
            addr("SQLite Users List", "list@sqlite-forum-demo.example"),
            work_me.clone(),
            "[sqlite-users] WAL checkpoint tuning for desktop apps",
            "Thread discussing incremental WAL checkpoints on Apple Silicon.",
            "Hi everyone, sharing benchmark numbers for WAL2 checkpoint intervals in local-first desktop apps.",
            None,
            "cat-forums",
            "gmail_category",
            None,
            None,
            false,
            None,
            "gmail",
            false,
            false,
            vec!["INBOX", "CATEGORY_FORUMS"],
            Some(serde_json::json!({
                "List-Id": "<sqlite-users.sqlite-forum-demo.example>",
                "Precedence": "list"
            })),
            now - ChronoDuration::hours(6) - ChronoDuration::minutes(40),
        ),
        // 16. Updates > Notifications (CI build update)
        make_single_demo_thread(
            "thr-demo-5",
            DEMO_WORK_ACCOUNT_ID,
            addr("Build Runner", "ci@northstar-demo.example"),
            work_me,
            "[CI] hearth-mail workspace suite passed (148 checks)",
            "All workspace unit and integration checks completed cleanly on macOS arm64.",
            "Build #904 passed on macos-arm64.\nDuration: 18s\nArtifacts: Hearth Mail.app",
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-notifications"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            None,
            now - ChronoDuration::hours(7),
        ),
        // 17. Primary + Needs Reply (human personal)
        make_single_demo_thread(
            "thr-demo-6",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Samira Patel", "samira@hearth-demo.example"),
            personal_me.clone(),
            "Saturday trailhead meetup time?",
            "Are we still aiming for 8:30 AM at the north parking lot?",
            "Hey Alex!\n\nAre we still aiming for 8:30 AM at the north parking lot on Saturday? Let me know if I should bring extra thermoses.\n\n— Samira",
            None,
            "cat-primary",
            "gmail_category",
            None,
            None,
            true,
            Some("rule"),
            "gmail",
            true,
            true,
            vec!["INBOX", "UNREAD", "STARRED", "CATEGORY_PERSONAL"],
            None,
            now - ChronoDuration::hours(9),
        ),
        // 18. Spam (Gmail SPAM label)
        make_single_demo_thread(
            "thr-demo-spam-1",
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Prize Desk", "promo@prize-claim-demo.example"),
            personal_me.clone(),
            "URGENT: Claim your synthetic prize voucher now",
            "Act immediately to unlock your synthetic voucher before it expires.",
            "Congratulations! Click immediately to claim your synthetic prize voucher.",
            None,
            "cat-spam",
            "gmail_spam",
            None,
            None,
            false,
            None,
            "gmail-spam",
            true,
            false,
            vec!["SPAM", "UNREAD"],
            Some(serde_json::json!({ "Precedence": "bulk" })),
            now - ChronoDuration::hours(10),
        ),
    ];

    // 19..25. 7 synthetic Robinhood order alerts on the SAME day with 7 distinct tickers
    // (for daily per-sender Updates > Notifications bundle: 5 tickers + "+2", expands to all 7 alerts).
    let rh_orders = [
        (
            "AAPL",
            "Your market order to buy AAPL was executed",
            "Executed: 2 shares of AAPL at $185.40.",
        ),
        (
            "MSFT",
            "Your limit order to buy MSFT was executed",
            "Executed: 1 share of MSFT at $412.10.",
        ),
        (
            "NVDA",
            "Your market order to buy NVDA was executed",
            "Executed: 3 shares of NVDA at $118.25.",
        ),
        (
            "VOO",
            "Your recurring order to buy VOO was executed",
            "Executed: 0.5 shares of VOO at $495.00.",
        ),
        (
            "AMZN",
            "Your limit order to sell AMZN was executed",
            "Executed: 2 shares of AMZN at $192.80.",
        ),
        (
            "GOOG",
            "Your market order to buy GOOG was executed",
            "Executed: 1 share of GOOG at $174.55.",
        ),
        (
            "META",
            "Your limit order to buy META was executed",
            "Executed: 1 share of META at $528.90.",
        ),
    ];
    for (idx, (ticker, subject, body)) in rh_orders.iter().enumerate() {
        let ts = now - ChronoDuration::seconds((idx as i64) + 1);
        threads.push(make_single_demo_thread(
            &format!("thr-demo-rh-{}", ticker.to_ascii_lowercase()),
            DEMO_PERSONAL_ACCOUNT_ID,
            addr("Robinhood", "noreply@robinhood.com"),
            personal_me.clone(),
            subject,
            body,
            body,
            None,
            "cat-updates",
            "gmail_category",
            Some("cat-notifications"),
            Some("rule"),
            false,
            None,
            "rules",
            false,
            false,
            vec!["INBOX", "CATEGORY_UPDATES"],
            Some(serde_json::json!({
                "List-Unsubscribe": "<mailto:unsub@robinhood.com>",
                "Precedence": "bulk"
            })),
            ts,
        ));
    }

    threads
}
