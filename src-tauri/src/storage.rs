use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use hearth_classify::RuleInput;
use hearth_core::{
    gmail_category_label_to_category_id, Account, AccountTabSource, Database, EmailAddress,
    FetchedThread, HearthError, ImapAccountConfig, LabelKind, Message, NetworkLogEntry,
    NetworkLogPurpose, Result, Thread, ThreadClassificationUpdate, CLASSIFICATION_SOURCE_FALLBACK,
    CLASSIFICATION_SOURCE_GMAIL_CATEGORY, CLASSIFICATION_SOURCE_GMAIL_SPAM,
    CLASSIFICATION_SOURCE_MANUAL, CLASSIFICATION_SOURCE_REPLIED, PRIMARY_CATEGORY_ID,
    UPDATES_CATEGORY_ID,
};
use crate::notifications::{NotificationCandidate, METADATA_NOTIFICATIONS_BASELINE_AT};
use rusqlite::{params, Connection, OptionalExtension};

pub fn upsert_account(db: &Database, account: &Account) -> Result<()> {
    let provider_str = account.provider.as_str();
    let last_sync_at = account.last_sync_at.map(|dt| dt.to_rfc3339());
    let created_at = account.created_at.to_rfc3339();
    let updated_at = account.updated_at.to_rfc3339();

    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO accounts (
                id, provider, email, display_name, avatar_url, sync_cursor,
                last_sync_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                provider = excluded.provider,
                email = excluded.email,
                display_name = excluded.display_name,
                avatar_url = excluded.avatar_url,
                sync_cursor = COALESCE(excluded.sync_cursor, accounts.sync_cursor),
                last_sync_at = COALESCE(excluded.last_sync_at, accounts.last_sync_at),
                updated_at = excluded.updated_at",
            params![
                account.id,
                provider_str,
                account.email,
                account.display_name,
                account.avatar_url,
                account.sync_cursor,
                last_sync_at,
                created_at,
                updated_at,
            ],
        )?;
        Ok(())
    })
}

pub fn get_account(db: &Database, account_id: &str) -> Result<Account> {
    db.list_accounts()?
        .into_iter()
        .find(|a| a.id == account_id)
        .ok_or_else(|| HearthError::NotFound(format!("account '{account_id}' not found")))
}

pub fn delete_account(db: &Database, account_id: &str) -> Result<()> {
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        // Tables without ON DELETE CASCADE foreign keys onto `accounts` are cleaned up explicitly.
        tx.execute(
            "DELETE FROM send_intents WHERE account_id = ?1",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM sender_rules WHERE account_id = ?1",
            params![account_id],
        )?;
        // `calendars.account_id` uses ON DELETE SET NULL; remove account-owned calendars
        // (and dependent rows defensively) so deleting an account never leaves orphans.
        tx.execute(
            "DELETE FROM calendar_event_attendees
             WHERE event_id IN (
                 SELECT id FROM calendar_events
                 WHERE calendar_id IN (SELECT id FROM calendars WHERE account_id = ?1)
             )",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM private_event_notes
             WHERE event_id IN (
                 SELECT id FROM calendar_events
                 WHERE calendar_id IN (SELECT id FROM calendars WHERE account_id = ?1)
             )",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM calendar_events
             WHERE calendar_id IN (SELECT id FROM calendars WHERE account_id = ?1)",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM calendars WHERE account_id = ?1",
            params![account_id],
        )?;
        // SQLite ON DELETE CASCADE does not run AFTER DELETE triggers unless recursive_triggers
        // is enabled, so delete messages, threads, and messages_fts explicitly (plus sweep_runs,
        // whose account_id uses ON DELETE SET NULL) to guarantee zero leftover email content.
        tx.execute(
            "DELETE FROM sweep_run_items WHERE account_id = ?1",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM sweep_runs WHERE account_id = ?1",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM messages_fts WHERE account_id = ?1",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM messages WHERE account_id = ?1",
            params![account_id],
        )?;
        tx.execute(
            "DELETE FROM threads WHERE account_id = ?1",
            params![account_id],
        )?;
        hearth_core::delete_account_draft_attachments_in_conn(&tx, account_id)?;
        let affected = tx.execute("DELETE FROM accounts WHERE id = ?1", params![account_id])?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "account '{account_id}' not found"
            )));
        }
        tx.commit()?;
        Ok(())
    })
}

pub fn update_account_sync(
    db: &Database,
    account_id: &str,
    sync_cursor: Option<&str>,
    synced_at: DateTime<Utc>,
) -> Result<()> {
    let synced_str = synced_at.to_rfc3339();
    db.with_connection(|conn| {
        let affected = conn.execute(
            "UPDATE accounts
             SET sync_cursor = COALESCE(?2, sync_cursor),
                 last_sync_at = ?3,
                 updated_at = ?3
             WHERE id = ?1",
            params![account_id, sync_cursor, synced_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "account '{account_id}' not found"
            )));
        }
        Ok(())
    })
}

/// Atomically switches an existing account (e.g. Gmail OAuth) to `provider = 'imap'`, clearing
/// the legacy sync cursor (Gmail API `historyId` is incompatible with IMAP `UIDVALIDITY:UIDNEXT`)
/// while preserving `account.id`, `email`, and all cached `threads` (whose `provider_thread_id`
/// matches Gmail `X-GM-THRID` hex).
pub fn switch_account_provider_to_imap(
    db: &Database,
    account_id: &str,
    cfg: &ImapAccountConfig,
    now: DateTime<Utc>,
) -> Result<Account> {
    let now_str = now.to_rfc3339();
    let failed_json = serde_json::to_string(&cfg.failed_auth_timestamps)
        .map_err(|e| HearthError::Serialization(e.to_string()))?;
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE accounts
             SET provider = 'imap',
                 sync_cursor = NULL,
                 updated_at = ?2
             WHERE id = ?1",
            params![account_id, now_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "account '{account_id}' not found"
            )));
        }
        tx.execute(
            "INSERT INTO imap_accounts (
                account_id, preset, imap_host, imap_port, imap_tls_mode,
                smtp_host, smtp_port, smtp_tls_mode, username,
                reconnect_required, reconnect_reason, failed_auth_timestamps_json, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, NULL, ?10, ?11)
             ON CONFLICT(account_id) DO UPDATE SET
                preset = excluded.preset,
                imap_host = excluded.imap_host,
                imap_port = excluded.imap_port,
                imap_tls_mode = excluded.imap_tls_mode,
                smtp_host = excluded.smtp_host,
                smtp_port = excluded.smtp_port,
                smtp_tls_mode = excluded.smtp_tls_mode,
                username = excluded.username,
                reconnect_required = 0,
                reconnect_reason = NULL,
                failed_auth_timestamps_json = excluded.failed_auth_timestamps_json,
                updated_at = excluded.updated_at",
            params![
                cfg.account_id,
                cfg.preset.as_str(),
                cfg.imap_host,
                i64::from(cfg.imap_port),
                cfg.imap_tls_mode.as_str(),
                cfg.smtp_host,
                i64::from(cfg.smtp_port),
                cfg.smtp_tls_mode.as_str(),
                cfg.username,
                failed_json,
                cfg.updated_at.to_rfc3339(),
            ],
        )?;
        hearth_core::force_disable_account_draft_sync_in_conn(&tx, account_id, &now_str)?;
        tx.commit()?;
        Ok(())
    })?;
    get_account(db, account_id)
}

pub fn resolve_category_id(db: &Database, slug_or_id: &str) -> Result<Option<String>> {
    db.resolve_category_id(slug_or_id)
}

pub fn upsert_fetched_threads(
    db: &Database,
    fetched_threads: &[FetchedThread],
    deleted_thread_ids: &[String],
) -> Result<()> {
    upsert_fetched_threads_with_new_messages(db, fetched_threads, deleted_thread_ids).map(|_| ())
}

/// Upserts fetched threads and messages, returning [`NotificationCandidate`] snapshots for
/// messages that did not previously exist in `messages` or `notification_seen_messages`.
///
/// Treats each non-empty `FetchedThread.messages` list as the authoritative snapshot for that
/// thread and prunes stale messages removed on the server. Use
/// [`upsert_fetched_threads_with_new_messages_opts`] with `prune_missing_messages = false` for
/// partial/incremental folder syncs (e.g. IMAP `UID n:*`).
pub fn upsert_fetched_threads_with_new_messages(
    db: &Database,
    fetched_threads: &[FetchedThread],
    deleted_thread_ids: &[String],
) -> Result<Vec<NotificationCandidate>> {
    upsert_fetched_threads_with_new_messages_opts(db, fetched_threads, deleted_thread_ids, true)
}

/// Finds an existing message ID in `messages` for `(account_id, thread_id)` whose stored
/// RFC 5322 `Message-ID` header matches `canonical_rfc_id`, preventing cross-folder IMAP
/// duplicates when folder-scoped UIDs differ.
fn find_existing_message_by_rfc_id(
    tx: &Connection,
    account_id: &str,
    thread_id: &str,
    canonical_rfc_id: &str,
) -> Result<Option<String>> {
    let mut stmt = tx.prepare(
        "SELECT id, headers_json
         FROM messages
         WHERE account_id = ?1 AND thread_id = ?2
           AND headers_json IS NOT NULL AND headers_json != ''",
    )?;
    let rows = stmt.query_map(params![account_id, thread_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    for row in rows {
        let (existing_id, headers_raw) = row?;
        if hearth_core::extract_canonical_message_id_str(headers_raw.as_deref()).as_deref()
            == Some(canonical_rfc_id)
        {
            return Ok(Some(existing_id));
        }
    }
    Ok(None)
}

/// Upserts fetched threads and messages with control over whether missing messages should be
/// pruned from `messages` (`true` for complete server thread snapshots such as Gmail `threads.get`,
/// `false` for partial/incremental sync batches such as IMAP `UID n:*`).
pub fn upsert_fetched_threads_with_new_messages_opts(
    db: &Database,
    fetched_threads: &[FetchedThread],
    deleted_thread_ids: &[String],
    prune_missing_messages: bool,
) -> Result<Vec<NotificationCandidate>> {
    db.with_connection(|conn| {
        ensure_notification_state_table(conn)?;
        let tx = conn.unchecked_transaction()?;
        let mut newly_inserted: Vec<NotificationCandidate> = Vec::new();

        hearth_core::subtract_deleted_threads_conn(&tx, deleted_thread_ids)?;

        for deleted_id in deleted_thread_ids {
            tx.execute(
                "DELETE FROM threads WHERE id = ?1 OR provider_thread_id = ?1",
                params![deleted_id],
            )?;
        }

        let mut repair_done_cache: HashMap<String, bool> = HashMap::new();
        let mut account_email_cache: HashMap<String, String> = HashMap::new();

        for ft in fetched_threads {
            let t = &ft.thread;
            // Protect threads with unresolved local write-back ops (pending, in_flight, or failed)
            // so background sync never overwrites optimistic archive/trash/star/read/spam state
            // before the op reaches the server.
            let has_active_local_op: bool = tx.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM op_queue
                    WHERE thread_id = ?1 AND status IN ('pending', 'in_flight', 'failed')
                )",
                params![t.id],
                |row| row.get(0),
            )?;

            // #121 AC5: While the one-time archive repair has not yet completed for this account,
            // never let an incoming server upsert pull a locally archived (non-trashed, non-spam)
            // thread back into Inbox.
            let repair_done = if let Some(&done) = repair_done_cache.get(&t.account_id) {
                done
            } else {
                let key = crate::repair::archive_repair_metadata_key(&t.account_id);
                let done = tx
                    .query_row(
                        "SELECT value FROM app_metadata WHERE key = ?1",
                        params![key],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .as_deref()
                    == Some("1");
                repair_done_cache.insert(t.account_id.clone(), done);
                done
            };
            let preserve_pre_repair_archive = if !repair_done {
                tx.query_row(
                    "SELECT is_archived = 1
                            AND is_trashed = 0
                            AND COALESCE(category_id, '') != ?2
                     FROM threads
                     WHERE id = ?1",
                    params![t.id, hearth_core::types::SPAM_CATEGORY_ID],
                    |row| row.get::<_, bool>(0),
                )
                .optional()?
                .unwrap_or(false)
            } else {
                false
            };

            let prev_needs_reply_state: Option<(bool, Option<String>, String)> = tx
                .query_row(
                    "SELECT needs_reply, needs_reply_source, updated_at
                     FROM threads
                     WHERE id = ?1",
                    params![t.id],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)? != 0,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()?;

            let has_gmail_spam = t
                .label_ids
                .iter()
                .any(|l| l == hearth_core::types::GMAIL_SPAM_LABEL)
                || ft.messages.iter().any(|m| {
                    m.label_ids
                        .iter()
                        .any(|l| l == hearth_core::types::GMAIL_SPAM_LABEL)
                });
            let has_gmail_inbox = t.label_ids.iter().any(|l| l == "INBOX")
                || ft
                    .messages
                    .iter()
                    .any(|m| m.label_ids.iter().any(|l| l == "INBOX"));

            let resolved_cat = if has_gmail_spam && !t.is_trashed {
                Some(hearth_core::types::SPAM_CATEGORY_ID.to_string())
            } else if let Some(cat_ref) = t.category_id.as_deref() {
                tx.query_row(
                    "SELECT id FROM categories WHERE (id = ?1 OR slug = ?1) AND is_hidden = 0",
                    params![cat_ref],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
            } else {
                None
            };
            let effective_is_archived = if has_gmail_spam && !t.is_trashed {
                false
            } else {
                t.is_archived
            };
            let effective_ai_provider_id = if has_gmail_spam && !t.is_trashed {
                t.ai_provider_id
                    .as_deref()
                    .or(Some("gmail-spam"))
                    .map(ToString::to_string)
            } else {
                t.ai_provider_id.clone()
            };
            let effective_classification_source = if has_gmail_spam && !t.is_trashed {
                Some(CLASSIFICATION_SOURCE_GMAIL_SPAM.to_string())
            } else {
                t.classification_source.clone()
            };
            let resolved_sub_cat = if has_gmail_spam && !t.is_trashed {
                None
            } else if let Some(sub_ref) = t.sub_category_id.as_deref() {
                tx.query_row(
                    "SELECT id FROM categories WHERE (id = ?1 OR slug = ?1) AND is_hidden = 0",
                    params![sub_ref],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
            } else {
                None
            };
            let effective_sub_source = if resolved_sub_cat.is_some() {
                t.sub_classification_source.clone()
            } else {
                None
            };
            let effective_needs_reply = if has_gmail_spam && !t.is_trashed {
                false
            } else {
                t.needs_reply
            };
            let effective_needs_reply_source = if has_gmail_spam && !t.is_trashed {
                None
            } else {
                t.needs_reply_source.clone()
            };
            let clear_gmail_spam_on_inbox: i64 = if !has_gmail_spam && has_gmail_inbox { 1 } else { 0 };

            let participants_json = serde_json::to_string(&t.participants)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            let snoozed_until = t.snoozed_until.map(|dt| dt.to_rfc3339());
            let last_message_at = t.last_message_at.to_rfc3339();
            let created_at = t.created_at.to_rfc3339();
            let updated_at = t.updated_at.to_rfc3339();

            tx.prepare_cached(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, sub_category_id, sub_classification_source,
                    needs_reply, needs_reply_source,
                    is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    classification_source, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)
                 ON CONFLICT(id) DO UPDATE SET
                    subject = excluded.subject,
                    snippet = excluded.snippet,
                    participants_json = excluded.participants_json,
                    category_id = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN 'cat-spam'
                        WHEN threads.category_id = 'cat-spam'
                             AND (threads.ai_provider_id IS NULL OR threads.ai_provider_id IN ('gmail-spam', 'imap-spam'))
                             AND ?24 = 1 THEN excluded.category_id
                        ELSE COALESCE(threads.category_id, excluded.category_id)
                    END,
                    sub_category_id = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN NULL
                        ELSE COALESCE(threads.sub_category_id, excluded.sub_category_id)
                    END,
                    sub_classification_source = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN NULL
                        ELSE COALESCE(threads.sub_classification_source, excluded.sub_classification_source)
                    END,
                    needs_reply = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN 0
                        WHEN threads.needs_reply_source IS NOT NULL THEN threads.needs_reply
                        WHEN threads.needs_reply = 1 THEN 1
                        ELSE excluded.needs_reply
                    END,
                    needs_reply_source = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN NULL
                        ELSE COALESCE(threads.needs_reply_source, excluded.needs_reply_source)
                    END,
                    is_unread = CASE WHEN ?25 = 1 THEN threads.is_unread ELSE excluded.is_unread END,
                    is_starred = CASE WHEN ?25 = 1 THEN threads.is_starred ELSE excluded.is_starred END,
                    is_archived = CASE WHEN ?25 = 1 OR ?26 = 1 THEN threads.is_archived ELSE excluded.is_archived END,
                    is_trashed = CASE WHEN ?25 = 1 THEN threads.is_trashed ELSE excluded.is_trashed END,
                    snoozed_until = CASE
                        WHEN ?25 = 1 THEN threads.snoozed_until
                        WHEN excluded.snoozed_until IS NOT NULL THEN excluded.snoozed_until
                        WHEN threads.snoozed_until IS NOT NULL
                             AND excluded.is_archived = 1
                             AND excluded.is_trashed = 0
                             AND excluded.message_count <= threads.message_count
                        THEN threads.snoozed_until
                        ELSE NULL
                    END,
                    last_message_at = CASE
                        WHEN ?27 = 0 AND threads.last_message_at > excluded.last_message_at THEN threads.last_message_at
                        ELSE excluded.last_message_at
                    END,
                    message_count = CASE
                        WHEN ?27 = 0 THEN MAX(threads.message_count, excluded.message_count)
                        ELSE excluded.message_count
                    END,
                    ai_confidence = COALESCE(threads.ai_confidence, excluded.ai_confidence),
                    ai_provider_id = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN COALESCE(excluded.ai_provider_id, 'gmail-spam')
                        WHEN threads.category_id = 'cat-spam'
                             AND threads.ai_provider_id IN ('gmail-spam', 'imap-spam')
                             AND ?24 = 1 THEN excluded.ai_provider_id
                        ELSE COALESCE(threads.ai_provider_id, excluded.ai_provider_id)
                    END,
                    classification_source = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN COALESCE(excluded.classification_source, 'gmail_spam')
                        WHEN threads.category_id = 'cat-spam'
                             AND (threads.ai_provider_id IS NULL OR threads.ai_provider_id IN ('gmail-spam', 'imap-spam') OR threads.classification_source = 'gmail_spam')
                             AND ?24 = 1 THEN excluded.classification_source
                        ELSE COALESCE(threads.classification_source, excluded.classification_source)
                    END,
                    updated_at = excluded.updated_at",
            )?
            .execute(
                params![
                    t.id,
                    t.account_id,
                    t.provider_thread_id,
                    t.subject,
                    t.snippet,
                    participants_json,
                    resolved_cat,
                    resolved_sub_cat,
                    effective_sub_source,
                    if effective_needs_reply { 1 } else { 0 },
                    effective_needs_reply_source,
                    if t.is_unread { 1 } else { 0 },
                    if t.is_starred { 1 } else { 0 },
                    if effective_is_archived { 1 } else { 0 },
                    if t.is_trashed { 1 } else { 0 },
                    snoozed_until,
                    last_message_at,
                    t.message_count as i64,
                    t.ai_confidence,
                    effective_ai_provider_id,
                    effective_classification_source,
                    created_at,
                    updated_at,
                    clear_gmail_spam_on_inbox,
                    if has_active_local_op { 1i64 } else { 0i64 },
                    if preserve_pre_repair_archive { 1i64 } else { 0i64 },
                    if prune_missing_messages { 1i64 } else { 0i64 },
                ],
            )?;

            for lbl in &ft.labels {
                let kind_str = match lbl.kind {
                    LabelKind::System => "system",
                    LabelKind::User => "user",
                    LabelKind::Category => "category",
                };
                tx.execute(
                    "INSERT INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(account_id, provider_label_id) DO UPDATE SET
                        name = excluded.name,
                        kind = excluded.kind,
                        color = COALESCE(excluded.color, labels.color)",
                    params![
                        lbl.id,
                        lbl.account_id,
                        lbl.provider_label_id,
                        lbl.name,
                        kind_str,
                        lbl.color,
                        lbl.created_at.to_rfc3339(),
                    ],
                )?;
            }

            let mut effective_label_ids: Vec<String> = Vec::new();
            let mut seen_label_ids: HashSet<String> = HashSet::new();
            for lbl in &ft.labels {
                if seen_label_ids.insert(lbl.provider_label_id.clone()) {
                    effective_label_ids.push(lbl.provider_label_id.clone());
                }
            }
            for provider_label_id in &t.label_ids {
                if seen_label_ids.insert(provider_label_id.clone()) {
                    effective_label_ids.push(provider_label_id.clone());
                }
            }
            for msg in &ft.messages {
                for provider_label_id in &msg.label_ids {
                    if seen_label_ids.insert(provider_label_id.clone()) {
                        effective_label_ids.push(provider_label_id.clone());
                    }
                }
            }

            if !effective_label_ids.is_empty() && !has_active_local_op {
                tx.execute(
                    "DELETE FROM thread_labels WHERE thread_id = ?1",
                    params![t.id],
                )?;
                for provider_label_id in &effective_label_ids {
                    if preserve_pre_repair_archive && provider_label_id == "INBOX" {
                        continue;
                    }
                    let kind_str = if provider_label_id.starts_with("CATEGORY_") {
                        "category"
                    } else if matches!(
                        provider_label_id.as_str(),
                        "INBOX"
                            | "SENT"
                            | "TRASH"
                            | "SPAM"
                            | "DRAFT"
                            | "UNREAD"
                            | "STARRED"
                            | "IMPORTANT"
                            | "CHAT"
                    ) {
                        "system"
                    } else {
                        "user"
                    };
                    let fallback_label_id = format!("{}:{provider_label_id}", t.account_id);
                    tx.execute(
                        "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                         VALUES (?1, ?2, ?3, ?3, ?4, NULL, ?5)",
                        params![
                            fallback_label_id,
                            t.account_id,
                            provider_label_id,
                            kind_str,
                            updated_at,
                        ],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO thread_labels (thread_id, label_id)
                         SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3",
                        params![t.id, t.account_id, provider_label_id],
                    )?;
                }
            }

            let mut kept_message_ids: HashSet<String> = HashSet::with_capacity(ft.messages.len());
            let mut thread_had_new_non_draft = false;
            for msg in &ft.messages {
                let mut target_msg_id = msg.id.clone();
                let mut matched_by_rfc_id = false;
                if !prune_missing_messages {
                    let exists_directly: bool = tx
                        .query_row(
                            "SELECT 1 FROM messages
                              WHERE id = ?1 OR (account_id = ?2 AND provider_message_id = ?3)
                             LIMIT 1",
                            params![msg.id, msg.account_id, msg.provider_message_id],
                            |_| Ok(()),
                        )
                        .optional()?
                        .is_some();
                    if !exists_directly {
                        if let Some(canon_rfc_id) =
                            hearth_core::extract_canonical_message_id(msg.headers_json.as_ref())
                        {
                            if let Some(existing_id) = find_existing_message_by_rfc_id(
                                &tx,
                                &msg.account_id,
                                &msg.thread_id,
                                &canon_rfc_id,
                            )? {
                                target_msg_id = existing_id;
                                matched_by_rfc_id = true;
                            }
                        }
                    }
                }
                kept_message_ids.insert(target_msg_id.clone());

                let already_known: bool = matched_by_rfc_id
                    || tx
                        .query_row(
                            "SELECT 1 FROM messages
                              WHERE id = ?1 OR (account_id = ?2 AND provider_message_id = ?3)
                             UNION ALL
                             SELECT 1 FROM notification_seen_messages
                              WHERE message_id = ?1
                             LIMIT 1",
                            params![target_msg_id, msg.account_id, msg.provider_message_id],
                            |_| Ok(()),
                        )
                        .optional()?
                        .is_some();

                let from_json = serde_json::to_string(&msg.from_addr)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let to_json = serde_json::to_string(&msg.to_addrs)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let cc_json = serde_json::to_string(&msg.cc_addrs)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let bcc_json = serde_json::to_string(&msg.bcc_addrs)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let headers_json = msg
                    .headers_json
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;

                let search_text = hearth_core::extract_searchable_body(
                    msg.body_text.as_deref(),
                    msg.body_html.as_deref(),
                );

                if matched_by_rfc_id {
                    tx.execute(
                        "UPDATE messages SET
                            subject = CASE WHEN ?2 != '' THEN ?2 ELSE subject END,
                            snippet = CASE WHEN ?3 != '' THEN ?3 ELSE snippet END,
                            body_text = COALESCE(?4, body_text),
                            body_html = COALESCE(?5, body_html),
                            search_text = CASE
                                WHEN ?6 != '' THEN ?6
                                ELSE COALESCE(search_text, ?6)
                            END,
                            is_unread = ?7,
                            is_draft = ?8,
                            has_attachments = CASE WHEN ?9 = 1 THEN 1 ELSE has_attachments END,
                            headers_json = COALESCE(headers_json, ?10)
                         WHERE id = ?1",
                        params![
                            target_msg_id,
                            msg.subject,
                            msg.snippet,
                            msg.body_text,
                            msg.body_html,
                            search_text,
                            if msg.is_unread { 1 } else { 0 },
                            if msg.is_draft { 1 } else { 0 },
                            if msg.has_attachments { 1 } else { 0 },
                            headers_json,
                        ],
                    )?;
                } else {
                    tx.prepare_cached(
                        "INSERT INTO messages (
                            id, thread_id, account_id, provider_message_id,
                            from_json, to_json, cc_json, bcc_json,
                            subject, snippet, body_text, body_html, search_text,
                            sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                         ON CONFLICT(id) DO UPDATE SET
                            subject = excluded.subject,
                            snippet = excluded.snippet,
                            body_text = COALESCE(excluded.body_text, messages.body_text),
                            body_html = COALESCE(excluded.body_html, messages.body_html),
                            search_text = CASE
                                WHEN excluded.search_text != '' THEN excluded.search_text
                                ELSE COALESCE(messages.search_text, excluded.search_text)
                            END,
                            is_unread = excluded.is_unread,
                            is_draft = excluded.is_draft,
                            has_attachments = CASE
                                WHEN excluded.has_attachments = 1 THEN 1
                                WHEN excluded.body_text IS NULL AND excluded.body_html IS NULL THEN messages.has_attachments
                                ELSE excluded.has_attachments
                            END,
                            headers_json = COALESCE(excluded.headers_json, messages.headers_json)",
                    )?
                    .execute(
                        params![
                            target_msg_id,
                            msg.thread_id,
                            msg.account_id,
                            msg.provider_message_id,
                            from_json,
                            to_json,
                            cc_json,
                            bcc_json,
                            msg.subject,
                            msg.snippet,
                            msg.body_text,
                            msg.body_html,
                            search_text,
                            msg.sent_at.to_rfc3339(),
                            if msg.is_unread { 1 } else { 0 },
                            if msg.is_draft { 1 } else { 0 },
                            if msg.has_attachments { 1 } else { 0 },
                            headers_json,
                            msg.created_at.to_rfc3339(),
                        ],
                    )?;
                }

                if !msg.label_ids.is_empty() {
                    if !matched_by_rfc_id {
                        tx.execute(
                            "DELETE FROM message_labels WHERE message_id = ?1",
                            params![target_msg_id],
                        )?;
                    }
                    let mut seen_msg_labels: HashSet<&str> = HashSet::new();
                    for provider_label_id in &msg.label_ids {
                        let trimmed = provider_label_id.trim();
                        if trimmed.is_empty() || !seen_msg_labels.insert(trimmed) {
                            continue;
                        }
                        let kind_str = if trimmed.starts_with("CATEGORY_") {
                            "category"
                        } else if matches!(
                            trimmed,
                            "INBOX"
                                | "SENT"
                                | "TRASH"
                                | "SPAM"
                                | "DRAFT"
                                | "UNREAD"
                                | "STARRED"
                                | "IMPORTANT"
                                | "CHAT"
                        ) {
                            "system"
                        } else {
                            "user"
                        };
                        let fallback_label_id = format!("{}:{trimmed}", msg.account_id);
                        tx.execute(
                            "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                             VALUES (?1, ?2, ?3, ?3, ?4, NULL, ?5)",
                            params![
                                fallback_label_id,
                                msg.account_id,
                                trimmed,
                                kind_str,
                                updated_at,
                            ],
                        )?;
                        tx.execute(
                            "INSERT OR IGNORE INTO message_labels (message_id, label_id)
                             SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3",
                            params![target_msg_id, msg.account_id, trimmed],
                        )?;
                    }
                }

                if !already_known {
                    if !msg.is_draft
                        && !msg.label_ids.iter().any(|l| l.eq_ignore_ascii_case("DRAFT"))
                    {
                        thread_had_new_non_draft = true;
                    }
                    let subject = if !msg.subject.trim().is_empty() {
                        msg.subject.clone()
                    } else {
                        t.subject.clone()
                    };
                    let snippet = if !msg.snippet.trim().is_empty() {
                        msg.snippet.clone()
                    } else {
                        t.snippet.clone()
                    };
                    newly_inserted.push(NotificationCandidate {
                        message_id: target_msg_id.clone(),
                        thread_id: msg.thread_id.clone(),
                        account_id: msg.account_id.clone(),
                        sender_name: msg.from_addr.name.clone(),
                        sender_email: msg.from_addr.email.clone(),
                        subject,
                        snippet,
                        body_text: msg.body_text.clone(),
                        body_html: msg.body_html.clone(),
                        sent_at: msg.sent_at,
                        is_unread: msg.is_unread,
                        is_draft: msg.is_draft,
                        message_label_ids: msg.label_ids.clone(),
                        thread_label_ids: effective_label_ids.clone(),
                        thread_is_trashed: t.is_trashed,
                        thread_is_archived: effective_is_archived,
                        category_id: resolved_cat.clone(),
                        sub_category_id: resolved_sub_cat.clone(),
                        needs_reply: effective_needs_reply,
                        phishing_risk: t
                            .decision_signals
                            .as_ref()
                            .and_then(|sig| sig.phishing_risk),
                    });
                }
            }

            if prune_missing_messages && !kept_message_ids.is_empty() {
                let stale_ids: Vec<String> = {
                    let mut stmt = tx.prepare("SELECT id FROM messages WHERE thread_id = ?1")?;
                    let rows = stmt.query_map(params![t.id], |row| row.get::<_, String>(0))?;
                    let mut out = Vec::new();
                    for row in rows {
                        let existing_id = row?;
                        if !kept_message_ids.contains(&existing_id) {
                            out.push(existing_id);
                        }
                    }
                    out
                };
                for stale_id in stale_ids {
                    tx.execute("DELETE FROM messages WHERE id = ?1", params![stale_id])?;
                }
            }

            tx.execute(
                "UPDATE threads
                 SET message_count = COALESCE(
                     NULLIF((SELECT COUNT(*) FROM messages WHERE thread_id = ?1), 0),
                     message_count
                 )
                 WHERE id = ?1",
                params![t.id],
            )?;

            let currently_needs_reply = prev_needs_reply_state
                .as_ref()
                .map(|(nr, _, _)| *nr)
                .unwrap_or(effective_needs_reply)
                || effective_needs_reply;
            if thread_had_new_non_draft
                && currently_needs_reply
                && !has_active_local_op
                && !(has_gmail_spam && !t.is_trashed)
            {
                let account_email_lower = if let Some(email) = account_email_cache.get(&t.account_id)
                {
                    email.as_str()
                } else {
                    let fetched_email = tx
                        .query_row(
                            "SELECT LOWER(COALESCE(email, '')) FROM accounts WHERE id = ?1",
                            params![t.account_id],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()?
                        .unwrap_or_default();
                    account_email_cache
                        .entry(t.account_id.clone())
                        .or_insert(fetched_email)
                        .as_str()
                };
                if let Some((true, latest_sent_at)) =
                    latest_non_draft_sender_is_user(&tx, &t.id, account_email_lower)?
                {
                    let allow_clear = match prev_needs_reply_state.as_ref() {
                        Some((true, Some(src), prev_updated_at))
                            if src == CLASSIFICATION_SOURCE_MANUAL =>
                        {
                            match (
                                DateTime::parse_from_rfc3339(&latest_sent_at),
                                DateTime::parse_from_rfc3339(prev_updated_at),
                            ) {
                                (Ok(sent_dt), Ok(updated_dt)) => sent_dt > updated_dt,
                                _ => false,
                            }
                        }
                        _ => true,
                    };
                    if allow_clear {
                        let cleared_at = Utc::now().to_rfc3339();
                        tx.execute(
                            "UPDATE threads
                             SET needs_reply = 0,
                                 needs_reply_source = ?2,
                                 updated_at = ?3
                             WHERE id = ?1 AND needs_reply = 1",
                            params![t.id, CLASSIFICATION_SOURCE_REPLIED, cleared_at],
                        )?;
                        for cand in &mut newly_inserted {
                            if cand.thread_id == t.id {
                                cand.needs_reply = false;
                            }
                        }
                    }
                }
            }
        }

        let upserted_thread_ids: Vec<String> = fetched_threads
            .iter()
            .map(|ft| ft.thread.id.clone())
            .collect();
        hearth_core::index_threads_conn(&tx, &upserted_thread_ids)?;

        tx.commit()?;
        Ok(newly_inserted)
    })
}

pub fn get_fetched_thread(db: &Database, thread_id: &str) -> Result<FetchedThread> {
    db.with_read_connection(|conn| {
        let mut thread_stmt = conn.prepare_cached(
            "SELECT id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, sub_category_id, sub_classification_source,
                    needs_reply, needs_reply_source,
                    is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    classification_source, created_at, updated_at,
                    urgency_score, urgency_confidence, phishing_risk, has_deadline, smart_rule_ids_json
             FROM threads
             WHERE id = ?1",
        )?;
        let mut thread: Thread = thread_stmt
            .query_row(params![thread_id], |row| {
                    let participants_raw: String = row.get(5)?;
                    let participants: Vec<EmailAddress> = serde_json::from_str(&participants_raw)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                5,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?;
                    let snoozed_until: Option<String> = row.get(15)?;
                    let last_message_at: String = row.get(16)?;
                    let created_at: String = row.get(21)?;
                    let updated_at: String = row.get(22)?;
                    let urgency_score: Option<f64> = row.get(23)?;
                    let urgency_confidence: Option<f64> = row.get(24)?;
                    let phishing_risk: Option<f64> = row.get(25)?;
                    let has_deadline: bool = row.get::<_, i64>(26)? != 0;
                    let smart_rule_ids_raw: String = row.get(27)?;
                    let smart_rule_ids: Vec<String> =
                        serde_json::from_str(&smart_rule_ids_raw).unwrap_or_default();
                    let sig = hearth_core::ThreadDecisionSignals {
                        urgency_score,
                        urgency_confidence,
                        phishing_risk,
                        has_deadline,
                        smart_rule_ids,
                    };
                    let decision_signals = if sig.is_empty() { None } else { Some(sig) };
                    Ok(Thread {
                        id: row.get(0)?,
                        account_id: row.get(1)?,
                        provider_thread_id: row.get(2)?,
                        subject: row.get(3)?,
                        snippet: row.get(4)?,
                        participants,
                        category_id: row.get(6)?,
                        sub_category_id: row.get(7)?,
                        sub_classification_source: row.get(8)?,
                        needs_reply: row.get::<_, i64>(9)? != 0,
                        needs_reply_source: row.get(10)?,
                        is_unread: row.get::<_, i64>(11)? != 0,
                        is_starred: row.get::<_, i64>(12)? != 0,
                        is_archived: row.get::<_, i64>(13)? != 0,
                        is_trashed: row.get::<_, i64>(14)? != 0,
                        snoozed_until: snoozed_until.as_deref().map(parse_rfc3339).transpose()?,
                        last_message_at: parse_rfc3339(&last_message_at)?,
                        message_count: row.get::<_, i64>(17)? as u32,
                        label_ids: Vec::new(),
                        ai_confidence: row.get(18)?,
                        ai_provider_id: row.get(19)?,
                        classification_source: row.get(20)?,
                        decision_signals,
                        created_at: parse_rfc3339(&created_at)?,
                        updated_at: parse_rfc3339(&updated_at)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| HearthError::NotFound(format!("thread '{thread_id}' not found")))?;

        let mut label_stmt = conn.prepare_cached(
            "SELECT l.provider_label_id
             FROM thread_labels tl
             JOIN labels l ON l.id = tl.label_id
             WHERE tl.thread_id = ?1",
        )?;
        let label_rows = label_stmt.query_map(params![thread_id], |row| row.get::<_, String>(0))?;
        let mut label_ids = Vec::new();
        for lr in label_rows {
            label_ids.push(lr?);
        }
        thread.label_ids = label_ids.clone();

        let mut msg_stmt = conn.prepare_cached(
            "SELECT id, thread_id, account_id, provider_message_id,
                    from_json, to_json, cc_json, bcc_json,
                    subject, snippet, body_text, body_html,
                    sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
             FROM messages
             WHERE thread_id = ?1
             ORDER BY sent_at ASC",
        )?;
        let msg_rows = msg_stmt.query_map(params![thread_id], |row| {
            let from_raw: String = row.get(4)?;
            let to_raw: String = row.get(5)?;
            let cc_raw: String = row.get(6)?;
            let bcc_raw: String = row.get(7)?;
            let headers_raw: Option<String> = row.get(16)?;
            let sent_at: String = row.get(12)?;
            let created_at: String = row.get(17)?;

            let from_addr: EmailAddress = serde_json::from_str(&from_raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
            })?;
            let to: Vec<EmailAddress> = serde_json::from_str(&to_raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(e))
            })?;
            let cc: Vec<EmailAddress> = serde_json::from_str(&cc_raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
            })?;
            let bcc: Vec<EmailAddress> = serde_json::from_str(&bcc_raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(e))
            })?;
            let headers = headers_raw
                .as_deref()
                .map(serde_json::from_str)
                .transpose()
                .map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        16,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;

            Ok(Message {
                id: row.get(0)?,
                thread_id: row.get(1)?,
                account_id: row.get(2)?,
                provider_message_id: row.get(3)?,
                from_addr,
                to_addrs: to,
                cc_addrs: cc,
                bcc_addrs: bcc,
                subject: row.get(8)?,
                snippet: row.get(9)?,
                body_text: row.get(10)?,
                body_html: row.get(11)?,
                sent_at: parse_rfc3339(&sent_at)?,
                is_unread: row.get::<_, i64>(13)? != 0,
                is_draft: row.get::<_, i64>(14)? != 0,
                has_attachments: row.get::<_, i64>(15)? != 0,
                headers_json: headers,
                label_ids: Vec::new(),
                created_at: parse_rfc3339(&created_at)?,
            })
        })?;

        let mut messages = Vec::new();
        for mr in msg_rows {
            messages.push(mr?);
        }

        let mut msg_lbl_stmt = conn.prepare_cached(
            "SELECT l.provider_label_id
             FROM message_labels ml
             JOIN labels l ON l.id = ml.label_id
             WHERE ml.message_id = ?1",
        )?;
        for msg in &mut messages {
            let rows = msg_lbl_stmt.query_map(params![msg.id], |row| row.get::<_, String>(0))?;
            let mut m_labels = Vec::new();
            for row in rows {
                m_labels.push(row?);
            }
            msg.label_ids = m_labels;
        }

        if !messages.is_empty() {
            thread.message_count = messages.len() as u32;
        }

        Ok(FetchedThread {
            thread,
            messages,
            labels: Vec::new(),
        })
    })
}

pub fn thread_has_gmail_spam_label(db: &Database, thread_id: &str) -> Result<bool> {
    db.with_connection(|conn| {
        let has_spam: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1
                FROM thread_labels tl
                JOIN labels l ON l.id = tl.label_id
                WHERE tl.thread_id = ?1
                  AND l.provider_label_id = ?2
            )",
            params![thread_id, hearth_core::types::GMAIL_SPAM_LABEL],
            |row| row.get(0),
        )?;
        Ok(has_spam)
    })
}

pub fn list_spam_provider_thread_ids(db: &Database, account_id: &str) -> Result<HashSet<String>> {
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT t.provider_thread_id
             FROM threads t
             WHERE t.account_id = ?1
               AND (
                   t.category_id = ?2
                   OR EXISTS (
                       SELECT 1
                       FROM thread_labels tl
                       JOIN labels l ON l.id = tl.label_id
                       WHERE tl.thread_id = t.id
                         AND l.provider_label_id = ?3
                   )
               )",
        )?;
        let rows = stmt.query_map(
            params![
                account_id,
                hearth_core::types::SPAM_CATEGORY_ID,
                hearth_core::types::GMAIL_SPAM_LABEL
            ],
            |row| row.get::<_, String>(0),
        )?;
        let mut out = HashSet::new();
        for row in rows {
            out.insert(row?);
        }
        Ok(out)
    })
}

pub fn list_account_provider_thread_ids(
    db: &Database,
    account_id: &str,
) -> Result<HashSet<String>> {
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT provider_thread_id
             FROM threads
             WHERE account_id = ?1",
        )?;
        let rows = stmt.query_map(params![account_id], |row| row.get::<_, String>(0))?;
        let mut out = HashSet::new();
        for row in rows {
            out.insert(row?);
        }
        Ok(out)
    })
}

pub fn get_thread_account_id(db: &Database, thread_id: &str) -> Result<Option<String>> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT account_id FROM threads WHERE id = ?1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(HearthError::from)
    })
}

/// Detects and persists `accounts.tab_source` for `account_id`, and when the account uses
/// Gmail categories (`AccountTabSource::Gmail`), refreshes every non-manual inbox thread's
/// top-level `category_id` from stored Gmail `CATEGORY_*` labels (latest message wins; falls
/// back to `cat-primary` with source `fallback` if none).
///
/// Preserves:
/// - Any thread whose `classification_source == 'manual'` (local top-level override).
/// - Any Updates `sub_category_id` / `sub_classification_source` (especially manual overrides)
///   while the thread stays in Updates (or manual sub-labels in general).
/// - Any `needs_reply` / `needs_reply_source` flag.
pub fn refresh_gmail_categories_for_account(
    db: &Database,
    account_id: &str,
) -> Result<(AccountTabSource, Vec<(String, String)>)> {
    let tab_source = db.detect_and_persist_account_tab_source(account_id)?;
    if tab_source != AccountTabSource::Gmail {
        return Ok((tab_source, Vec::new()));
    }

    struct GmailRefreshCandidate {
        thread_id: String,
        existing_cat: Option<String>,
        existing_src: Option<String>,
        existing_sub_src: Option<String>,
    }

    let now_str = Utc::now().to_rfc3339();
    let updated = db.with_connection(|conn| {
        let candidates: Vec<GmailRefreshCandidate> = {
            let mut stmt = conn.prepare(
                "SELECT t.id, t.category_id, t.classification_source, t.sub_classification_source
                 FROM threads t
                 WHERE t.account_id = ?1
                   AND t.is_trashed = 0
                   AND t.is_archived = 0
                   AND COALESCE(t.classification_source, '') != 'manual'
                   AND COALESCE(t.category_id, '') != 'cat-spam'
                   AND NOT EXISTS (
                       SELECT 1
                       FROM thread_labels tl
                       JOIN labels l ON l.id = tl.label_id
                       WHERE tl.thread_id = t.id
                         AND l.provider_label_id = 'SPAM'
                   )",
            )?;
            let rows = stmt.query_map(params![account_id], |row| {
                Ok(GmailRefreshCandidate {
                    thread_id: row.get(0)?,
                    existing_cat: row.get(1)?,
                    existing_src: row.get(2)?,
                    existing_sub_src: row.get(3)?,
                })
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            out
        };

        let tx = conn.unchecked_transaction()?;
        let mut changed: Vec<(String, String)> = Vec::new();
        for GmailRefreshCandidate {
            thread_id,
            existing_cat,
            existing_src,
            existing_sub_src,
        } in candidates
        {
            let gmail_cat = resolve_latest_gmail_category_id_conn(&tx, &thread_id)?;
            let (next_cat, next_src) = match gmail_cat {
                Some(cat_id) => (cat_id, CLASSIFICATION_SOURCE_GMAIL_CATEGORY),
                None => (PRIMARY_CATEGORY_ID, CLASSIFICATION_SOURCE_FALLBACK),
            };
            let cat_changed = existing_cat.as_deref() != Some(next_cat)
                || existing_src.as_deref() != Some(next_src);
            if !cat_changed {
                continue;
            }
            let clear_non_manual_sub = next_cat != UPDATES_CATEGORY_ID
                && existing_sub_src.as_deref() != Some(CLASSIFICATION_SOURCE_MANUAL);
            if clear_non_manual_sub {
                tx.execute(
                    "UPDATE threads
                     SET category_id = ?2,
                         classification_source = ?3,
                         sub_category_id = NULL,
                         sub_classification_source = NULL,
                         updated_at = ?4
                     WHERE id = ?1",
                    params![thread_id, next_cat, next_src, now_str],
                )?;
            } else {
                tx.execute(
                    "UPDATE threads
                     SET category_id = ?2,
                         classification_source = ?3,
                         updated_at = ?4
                     WHERE id = ?1",
                    params![thread_id, next_cat, next_src, now_str],
                )?;
            }
            changed.push((thread_id, next_cat.to_string()));
        }
        tx.commit()?;
        Ok(changed)
    })?;

    Ok((tab_source, updated))
}

fn resolve_latest_gmail_category_label_conn(
    conn: &Connection,
    thread_id: &str,
) -> Result<Option<String>> {
    // 1. Prefer the chronologically latest message with a Gmail `CATEGORY_*` label.
    let from_messages: Option<String> = conn
        .query_row(
            "SELECT l.provider_label_id
             FROM messages m
             JOIN message_labels ml ON ml.message_id = m.id
             JOIN labels l ON l.id = ml.label_id
             WHERE m.thread_id = ?1
               AND UPPER(l.provider_label_id) IN (
                   'CATEGORY_PERSONAL',
                   'CATEGORY_SOCIAL',
                   'CATEGORY_PROMOTIONS',
                   'CATEGORY_UPDATES',
                   'CATEGORY_FORUMS'
               )
             ORDER BY m.sent_at DESC, m.rowid DESC
             LIMIT 1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()?;
    if from_messages.is_some() {
        return Ok(from_messages);
    }

    // 2. Fallback to `thread_labels` if per-message labels weren't populated yet.
    let from_thread: Option<String> = conn
        .query_row(
            "SELECT l.provider_label_id
             FROM thread_labels tl
             JOIN labels l ON l.id = tl.label_id
             WHERE tl.thread_id = ?1
               AND UPPER(l.provider_label_id) IN (
                   'CATEGORY_PERSONAL',
                   'CATEGORY_SOCIAL',
                   'CATEGORY_PROMOTIONS',
                   'CATEGORY_UPDATES',
                   'CATEGORY_FORUMS'
               )
             LIMIT 1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(from_thread)
}

fn resolve_latest_gmail_category_id_conn(
    conn: &Connection,
    thread_id: &str,
) -> Result<Option<&'static str>> {
    let label = resolve_latest_gmail_category_label_conn(conn, thread_id)?;
    Ok(label
        .as_deref()
        .and_then(gmail_category_label_to_category_id))
}

pub fn update_thread_classification_v6(
    db: &Database,
    thread_id: &str,
    update: &ThreadClassificationUpdate,
) -> Result<Option<(String, Option<String>)>> {
    let existing_account: Option<String> = db.with_connection(|conn| {
        conn.query_row(
            "SELECT account_id FROM threads WHERE id = ?1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(HearthError::from)
    })?;
    let Some(account_id) = existing_account else {
        return Ok(None);
    };
    let updated = db.update_thread_classification_v6(thread_id, update)?;
    if !updated {
        return Ok(None);
    }
    let final_cat: Option<String> = db.with_connection(|conn| {
        conn.query_row(
            "SELECT category_id FROM threads WHERE id = ?1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(HearthError::from)
    })?
    .flatten();
    Ok(Some((account_id, final_cat)))
}

pub fn update_thread_classification(
    db: &Database,
    thread_id: &str,
    category_slug_or_id: Option<&str>,
    confidence: f64,
    provider_id: &str,
) -> Result<Option<(String, Option<String>)>> {
    update_thread_classification_with_source(
        db,
        thread_id,
        category_slug_or_id,
        confidence,
        provider_id,
        None,
        false,
    )
}

pub fn update_thread_classification_with_source(
    db: &Database,
    thread_id: &str,
    category_slug_or_id: Option<&str>,
    confidence: f64,
    provider_id: &str,
    classification_source: Option<&str>,
    respect_manual: bool,
) -> Result<Option<(String, Option<String>)>> {
    let resolved_cat = match category_slug_or_id {
        Some(raw) => resolve_category_id(db, raw)?,
        None => None,
    };
    let effective_provider_id = if provider_id.trim().is_empty() {
        "classifier"
    } else {
        provider_id
    };

    let existing: Option<(String, Option<String>)> = db.with_connection(|conn| {
        conn.query_row(
            "SELECT account_id, classification_source FROM threads WHERE id = ?1",
            params![thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(HearthError::from)
    })?;
    let Some((account_id, existing_source)) = existing else {
        return Ok(None);
    };
    if respect_manual && existing_source.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL) {
        return Ok(None);
    }

    db.update_thread_classification_with_source(
        thread_id,
        resolved_cat.as_deref(),
        Some(confidence),
        Some(effective_provider_id),
        classification_source,
    )?;

    Ok(Some((account_id, resolved_cat)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadNeedsReplyState {
    pub needs_reply: bool,
    pub needs_reply_source: Option<String>,
    pub category_id: Option<String>,
    pub is_trashed: bool,
}

pub fn get_thread_needs_reply_state(
    db: &Database,
    thread_id: &str,
) -> Result<Option<ThreadNeedsReplyState>> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT needs_reply, needs_reply_source, category_id, is_trashed
             FROM threads
             WHERE id = ?1",
            params![thread_id],
            |row| {
                Ok(ThreadNeedsReplyState {
                    needs_reply: row.get::<_, i64>(0)? != 0,
                    needs_reply_source: row.get(1)?,
                    category_id: row.get(2)?,
                    is_trashed: row.get::<_, i64>(3)? != 0,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    })
}

/// Clears `needs_reply` on a thread after the user sends a reply to it, storing
/// `CLASSIFICATION_SOURCE_REPLIED` so a subsequent incoming reply can re-flag it.
/// Returns `Some((local_thread_id, category_id))` when the flag transitioned from `1` to `0`.
pub fn clear_needs_reply_on_reply(
    db: &Database,
    account_id: &str,
    thread_ref: Option<&str>,
    provider_thread_id: Option<&str>,
) -> Result<Option<(String, Option<String>)>> {
    let primary = thread_ref.map(str::trim).filter(|s| !s.is_empty());
    let fallback = provider_thread_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && Some(*s) != primary);
    if primary.is_none() && fallback.is_none() {
        return Ok(None);
    }
    let now = Utc::now().to_rfc3339();
    db.with_connection(|conn| {
        let mut target: Option<(String, Option<String>, bool)> = None;
        for candidate in [primary, fallback].into_iter().flatten() {
            let found = conn
                .query_row(
                    "SELECT id, category_id, needs_reply
                     FROM threads
                     WHERE id = ?1 OR (account_id = ?2 AND provider_thread_id = ?1)
                     LIMIT 1",
                    params![candidate, account_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, i64>(2)? != 0,
                        ))
                    },
                )
                .optional()?;
            if found.is_some() {
                target = found;
                break;
            }
        }
        let Some((thread_id, category_id, was_needs_reply)) = target else {
            return Ok(None);
        };
        if !was_needs_reply {
            return Ok(None);
        }
        let changed = conn.execute(
            "UPDATE threads
             SET needs_reply = 0,
                 needs_reply_source = ?2,
                 updated_at = ?3
             WHERE id = ?1 AND needs_reply = 1",
            params![thread_id, CLASSIFICATION_SOURCE_REPLIED, now],
        )?;
        if changed > 0 {
            Ok(Some((thread_id, category_id)))
        } else {
            Ok(None)
        }
    })
}

fn latest_non_draft_sender_is_user(
    conn: &Connection,
    thread_id: &str,
    account_email_lower: &str,
) -> rusqlite::Result<Option<(bool, String)>> {
    let row = conn
        .query_row(
            "SELECT m.from_json,
                    m.sent_at,
                    EXISTS(
                        SELECT 1 FROM message_labels ml
                        JOIN labels l ON l.id = ml.label_id
                        WHERE ml.message_id = m.id AND UPPER(l.provider_label_id) = 'SENT'
                    ) AS has_sent_label
             FROM messages m
             WHERE m.thread_id = ?1
               AND m.is_draft = 0
               AND NOT EXISTS(
                   SELECT 1 FROM message_labels ml
                   JOIN labels l ON l.id = ml.label_id
                   WHERE ml.message_id = m.id AND UPPER(l.provider_label_id) = 'DRAFT'
               )
             ORDER BY m.sent_at DESC, m.rowid DESC
             LIMIT 1",
            params![thread_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(|(from_raw, sent_at, has_sent_label)| {
        let is_from_user = has_sent_label
            || (!account_email_lower.is_empty()
                && parse_email_from_json(&from_raw)
                    .as_deref()
                    .is_some_and(|e| e.eq_ignore_ascii_case(account_email_lower)));
        (is_from_user, sent_at)
    }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadClassificationCandidate {
    pub thread_id: String,
    pub account_id: String,
    pub subject: String,
    pub body_excerpt: String,
    pub from_address: String,
    pub headers: HashMap<String, String>,
    pub label_ids: Vec<String>,
    pub has_user_sent_message: bool,
    pub latest_message_is_from_user: bool,
}

impl ThreadClassificationCandidate {
    pub fn to_rule_input(&self) -> RuleInput {
        RuleInput {
            account_id: Some(self.account_id.clone()),
            from_address: self.from_address.clone(),
            subject: self.subject.clone(),
            body_excerpt: self.body_excerpt.clone(),
            headers: self.headers.clone(),
            label_ids: self.label_ids.clone(),
            has_user_sent_message: self.has_user_sent_message,
            latest_message_is_from_user: self.latest_message_is_from_user,
        }
    }
}

pub fn load_thread_rule_input(
    db: &Database,
    thread_id: &str,
    subject_override: Option<&str>,
    body_override: Option<&str>,
) -> Result<Option<(String, RuleInput)>> {
    db.with_connection(|conn| {
        let thread_row: Option<(String, String, String, String, String)> = conn
            .query_row(
                "SELECT t.account_id, t.subject, t.snippet, t.participants_json,
                        LOWER(COALESCE(a.email, ''))
                 FROM threads t
                 LEFT JOIN accounts a ON a.id = t.account_id
                 WHERE t.id = ?1",
                params![thread_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((account_id, subject, snippet, participants_json, account_email)) = thread_row
        else {
            return Ok(None);
        };

        let mut candidate = build_classification_candidate_conn(
            conn,
            thread_id.to_string(),
            account_id.clone(),
            subject,
            snippet,
            &participants_json,
            &account_email,
        )?;
        if let Some(subj) = subject_override.map(str::trim).filter(|s| !s.is_empty()) {
            candidate.subject = subj.to_string();
        }
        if let Some(body) = body_override.map(str::trim).filter(|s| !s.is_empty()) {
            candidate.body_excerpt = truncate_chars(body, 1200);
        }
        Ok(Some((account_id, candidate.to_rule_input())))
    })
}

pub fn list_threads_for_classification(
    db: &Database,
    account_id: Option<&str>,
    only_unevaluated: bool,
    reclassify_all: bool,
    limit: usize,
) -> Result<Vec<ThreadClassificationCandidate>> {
    // NEVER select or overwrite manually categorized threads (`classification_source = 'manual'`).
    // When `!reclassify_all`, skip threads already categorized or stamped with `ai_provider_id`.
    let _ = only_unevaluated;
    let category_filter = if reclassify_all {
        ""
    } else {
        "AND t.ai_provider_id IS NULL
         AND (
             t.category_id IS NULL
             OR t.classification_source IN ('gmail_category', 'fallback')
             OR (t.category_id = 'cat-updates' AND t.sub_category_id IS NULL)
         )"
    };

    let sql = format!(
        "SELECT
            t.id,
            t.account_id,
            t.subject,
            t.snippet,
            t.participants_json,
            LOWER(COALESCE(a.email, '')) AS account_email
         FROM threads t
         LEFT JOIN accounts a ON a.id = t.account_id
         WHERE t.is_trashed = 0
           AND t.is_archived = 0
           AND COALESCE(t.classification_source, '') != 'manual'
           AND COALESCE(t.category_id, '') != 'cat-spam'
           AND NOT EXISTS (
               SELECT 1
               FROM thread_labels tl
               JOIN labels l ON l.id = tl.label_id
               WHERE tl.thread_id = t.id
                 AND l.provider_label_id = 'SPAM'
           )
           AND (?1 IS NULL OR t.account_id = ?1)
           {category_filter}
         ORDER BY t.last_message_at DESC
         LIMIT ?2"
    );

    let limit_i64 = limit.min(i64::MAX as usize) as i64;
    db.with_connection(|conn| {
        let base_rows: Vec<(String, String, String, String, String, String)> = {
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![account_id, limit_i64], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })?;
            let mut collected = Vec::new();
            for row in rows {
                collected.push(row?);
            }
            collected
        };

        let mut out = Vec::with_capacity(base_rows.len());
        for (tid, acc_id, subject, snippet, participants_json, account_email) in base_rows {
            out.push(build_classification_candidate_conn(
                conn,
                tid,
                acc_id,
                subject,
                snippet,
                &participants_json,
                &account_email,
            )?);
        }
        Ok(out)
    })
}

fn build_classification_candidate_conn(
    conn: &Connection,
    thread_id: String,
    account_id: String,
    thread_subject: String,
    thread_snippet: String,
    participants_json: &str,
    account_email_lower: &str,
) -> Result<ThreadClassificationCandidate> {
    let latest_gmail_category_label = resolve_latest_gmail_category_label_conn(conn, &thread_id)?;
    let mut label_ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT l.provider_label_id
             FROM thread_labels tl
             JOIN labels l ON l.id = tl.label_id
             WHERE tl.thread_id = ?1",
        )?;
        let rows = stmt.query_map(params![thread_id], |row| row.get::<_, String>(0))?;
        let mut labels = Vec::new();
        for row in rows {
            labels.push(row?);
        }
        labels
    };
    // Ensure multi-message threads present ONLY the chronologically latest message's
    // `CATEGORY_*` label to the classifier pipeline.
    if let Some(latest_cat_lbl) = latest_gmail_category_label {
        label_ids.retain(|l| !l.to_ascii_uppercase().starts_with("CATEGORY_"));
        label_ids.push(latest_cat_lbl);
    }

    struct MsgMeta {
        from_raw: String,
        subject: String,
        snippet: String,
        body_text: Option<String>,
        body_html: Option<String>,
        headers_raw: Option<String>,
        is_draft: bool,
        has_sent_label: bool,
        has_draft_label: bool,
    }

    let messages: Vec<MsgMeta> = {
        let mut stmt = conn.prepare(
            "SELECT m.from_json, m.subject, m.snippet, m.body_text, m.body_html, m.headers_json,
                    m.is_draft,
                    EXISTS(
                        SELECT 1 FROM message_labels ml
                        JOIN labels l ON l.id = ml.label_id
                        WHERE ml.message_id = m.id AND UPPER(l.provider_label_id) = 'SENT'
                    ) AS has_sent_label,
                    EXISTS(
                        SELECT 1 FROM message_labels ml
                        JOIN labels l ON l.id = ml.label_id
                        WHERE ml.message_id = m.id AND UPPER(l.provider_label_id) = 'DRAFT'
                    ) AS has_draft_label
             FROM messages m
             WHERE m.thread_id = ?1
             ORDER BY m.sent_at DESC, m.rowid DESC",
        )?;
        let rows = stmt.query_map(params![thread_id], |row| {
            Ok(MsgMeta {
                from_raw: row.get(0)?,
                subject: row.get(1)?,
                snippet: row.get(2)?,
                body_text: row.get(3)?,
                body_html: row.get(4)?,
                headers_raw: row.get(5)?,
                is_draft: row.get::<_, i64>(6)? != 0,
                has_sent_label: row.get(7)?,
                has_draft_label: row.get(8)?,
            })
        })?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row?);
        }
        collected
    };

    let mut has_user_sent_message = if messages.is_empty() {
        label_ids.iter().any(|l| l.eq_ignore_ascii_case("SENT"))
    } else {
        false
    };
    let mut latest_message_is_from_user: Option<bool> = None;
    let mut latest_non_draft_msg: Option<&MsgMeta> = None;

    let mut non_self_from: Option<String> = None;
    let mut non_self_headers: Option<HashMap<String, String>> = None;
    let mut fallback_from: Option<String> = None;
    let mut fallback_headers: Option<HashMap<String, String>> = None;

    for msg in &messages {
        let is_draft = msg.is_draft || msg.has_draft_label;
        let parsed_email = parse_email_from_json(&msg.from_raw);
        let parsed_headers = msg
            .headers_raw
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .map(|val| RuleInput::parse_headers_json(Some(&val)))
            .unwrap_or_default();

        let is_from_user = msg.has_sent_label
            || (!account_email_lower.is_empty()
                && parsed_email
                    .as_deref()
                    .is_some_and(|e| e.eq_ignore_ascii_case(account_email_lower)));

        if !is_draft && latest_non_draft_msg.is_none() {
            latest_non_draft_msg = Some(msg);
            latest_message_is_from_user = Some(is_from_user);
        }

        if is_from_user {
            if !is_draft {
                has_user_sent_message = true;
            }
        } else if let Some(ref email) = parsed_email {
            if non_self_from.is_none() {
                non_self_from = Some(email.clone());
                if !parsed_headers.is_empty() {
                    non_self_headers = Some(parsed_headers.clone());
                }
            }
        }
        if let Some(ref email) = parsed_email {
            if fallback_from.is_none() {
                fallback_from = Some(email.clone());
            }
        }
        if fallback_headers.is_none() && !parsed_headers.is_empty() {
            fallback_headers = Some(parsed_headers);
        }
    }

    let from_address = non_self_from
        .or(fallback_from)
        .or_else(|| extract_sender_from_participants(participants_json, account_email_lower))
        .unwrap_or_default();

    let headers = non_self_headers.or(fallback_headers).unwrap_or_default();

    let latest_msg = latest_non_draft_msg.or_else(|| messages.first());
    let subject = if !thread_subject.trim().is_empty() {
        thread_subject
    } else {
        latest_msg
            .map(|m| m.subject.clone())
            .unwrap_or_default()
    };

    let raw_text = latest_msg
        .and_then(|m| {
            m.body_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        })
        .or_else(|| {
            latest_msg.and_then(|m| {
                m.body_html
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(hearth_core::snippet::extract_visible_text_from_html)
                    .filter(|s| !s.is_empty())
            })
        })
        .or_else(|| {
            latest_msg
                .map(|m| m.snippet.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            let trimmed = thread_snippet.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
        .unwrap_or_default();

    Ok(ThreadClassificationCandidate {
        thread_id,
        account_id,
        subject,
        body_excerpt: truncate_chars(&raw_text, 1200),
        from_address,
        headers,
        label_ids,
        has_user_sent_message,
        latest_message_is_from_user: latest_message_is_from_user.unwrap_or(false),
    })
}

fn parse_email_from_json(raw: &str) -> Option<String> {
    if let Ok(addr) = serde_json::from_str::<EmailAddress>(raw) {
        let email = addr.email.trim().to_ascii_lowercase();
        if !email.is_empty() {
            return Some(email);
        }
    }
    let val = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    val.get("email")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

fn extract_sender_from_participants(
    participants_json: &str,
    account_email_lower: &str,
) -> Option<String> {
    let participants: Vec<EmailAddress> = serde_json::from_str(participants_json).ok()?;
    let mut fallback: Option<String> = None;
    for p in participants {
        let email = p.email.trim().to_ascii_lowercase();
        if email.is_empty() {
            continue;
        }
        if account_email_lower.is_empty() || !email.eq_ignore_ascii_case(account_email_lower) {
            return Some(email);
        }
        if fallback.is_none() {
            fallback = Some(email);
        }
    }
    fallback
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    match trimmed.char_indices().nth(max_chars) {
        Some((idx, _)) => trimmed[..idx].to_string(),
        None => trimmed.to_string(),
    }
}

pub fn list_network_log_after(
    db: &Database,
    after_created_at: DateTime<Utc>,
) -> Result<Vec<NetworkLogEntry>> {
    let after_str = after_created_at.to_rfc3339();
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, purpose, provider_id, method, host, path, status_code,
                    bytes_sent, bytes_received, duration_ms, user_approved, error,
                    throttled, retry_attempt, repair_count, created_at
             FROM network_log
             WHERE created_at >= ?1
             ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![after_str], |row| {
            let purpose_str: String = row.get(1)?;
            let purpose: NetworkLogPurpose =
                serde_json::from_value(serde_json::Value::String(purpose_str)).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
            let status_code: Option<i64> = row.get(6)?;
            let retry_attempt: Option<i64> = row.get(13)?;
            let repair_count: Option<i64> = row.get(14)?;
            let created_at: String = row.get(15)?;
            Ok(NetworkLogEntry {
                id: row.get(0)?,
                purpose,
                provider_id: row.get(2)?,
                method: row.get(3)?,
                host: row.get(4)?,
                path: row.get(5)?,
                status_code: status_code.map(|v| v as u16),
                bytes_sent: row.get::<_, i64>(7)? as u64,
                bytes_received: row.get::<_, i64>(8)? as u64,
                duration_ms: row.get::<_, i64>(9)? as u64,
                user_approved: row.get::<_, i64>(10)? != 0,
                error: row.get(11)?,
                throttled: row.get::<_, i64>(12)? != 0,
                retry_attempt: retry_attempt.and_then(|v| u32::try_from(v).ok()),
                repair_count: repair_count.and_then(|v| u32::try_from(v).ok()),
                created_at: parse_rfc3339(&created_at)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    })
}

fn parse_rfc3339(value: &str) -> std::result::Result<DateTime<Utc>, rusqlite::Error> {
    DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })
}

fn ensure_notification_state_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS notification_seen_messages (
            message_id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            seen_at TEXT NOT NULL,
            notified INTEGER NOT NULL DEFAULT 0 CHECK (notified IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS idx_notification_seen_account
            ON notification_seen_messages (account_id, seen_at DESC);",
    )?;
    Ok(())
}

/// Ensures `notification_seen_messages` exists and records the one-time install/launch
/// baseline timestamp in `app_metadata`. On first run of this feature against an existing
/// database, every pre-existing row in `messages` is seeded as seen (`notified = 0`) so
/// historical messages are never notified after an update or relaunch.
pub fn ensure_notification_baseline(db: &Database, now: DateTime<Utc>) -> Result<DateTime<Utc>> {
    db.with_connection(|conn| {
        ensure_notification_state_table(conn)?;
        let existing: Option<String> = conn
            .query_row(
                "SELECT value FROM app_metadata WHERE key = ?1",
                params![METADATA_NOTIFICATIONS_BASELINE_AT],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(raw) = existing {
            if let Ok(parsed) = DateTime::parse_from_rfc3339(&raw) {
                return Ok(parsed.with_timezone(&Utc));
            }
        }

        let now_str = now.to_rfc3339();
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO notification_seen_messages (message_id, account_id, seen_at, notified)
             SELECT id, account_id, created_at, 0 FROM messages",
            [],
        )?;
        tx.execute(
            "INSERT INTO app_metadata (key, value, updated_at)
             VALUES (?1, ?2, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![METADATA_NOTIFICATIONS_BASELINE_AT, now_str],
        )?;
        tx.commit()?;
        Ok(now)
    })
}

/// Persists `message_ids` as seen in `notification_seen_messages` so they are never
/// re-notified on a subsequent resync or relaunch.
pub fn mark_messages_notification_seen(
    db: &Database,
    account_id: &str,
    message_ids: &[String],
    notified_ids: &HashSet<String>,
    seen_at: DateTime<Utc>,
) -> Result<()> {
    if message_ids.is_empty() {
        return Ok(());
    }
    let seen_str = seen_at.to_rfc3339();
    db.with_connection(|conn| {
        ensure_notification_state_table(conn)?;
        let tx = conn.unchecked_transaction()?;
        let mut stmt = tx.prepare(
            "INSERT INTO notification_seen_messages (message_id, account_id, seen_at, notified)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(message_id) DO NOTHING",
        )?;
        for msg_id in message_ids {
            let trimmed = msg_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            let notified = if notified_ids.contains(trimmed) { 1i64 } else { 0i64 };
            stmt.execute(params![trimmed, account_id, seen_str, notified])?;
        }
        drop(stmt);
        tx.commit()?;
        Ok(())
    })
}

/// Returns the subset of `message_ids` already persisted in `notification_seen_messages`.
pub fn list_seen_notification_message_ids(
    db: &Database,
    message_ids: &[String],
) -> Result<HashSet<String>> {
    if message_ids.is_empty() {
        return Ok(HashSet::new());
    }
    db.with_connection(|conn| {
        ensure_notification_state_table(conn)?;
        let mut seen = HashSet::new();
        let mut stmt = conn.prepare(
            "SELECT message_id FROM notification_seen_messages WHERE message_id = ?1 LIMIT 1",
        )?;
        for msg_id in message_ids {
            let trimmed = msg_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(found) = stmt
                .query_row(params![trimmed], |row| row.get::<_, String>(0))
                .optional()?
            {
                seen.insert(found);
            }
        }
        Ok(seen)
    })
}

/// Refreshes each candidate's post-classification thread and message flags from SQLite
/// so notifications always see the authoritative category (e.g. `cat-needs-reply`, `cat-spam`)
/// and read/trash/archive state.
pub fn hydrate_notification_candidates(
    db: &Database,
    candidates: &mut [NotificationCandidate],
) -> Result<()> {
    if candidates.is_empty() {
        return Ok(());
    }
    db.with_connection(|conn| {
        let mut thread_stmt = conn.prepare(
            "SELECT category_id, sub_category_id, needs_reply, is_unread, is_archived, is_trashed, subject, snippet, phishing_risk
             FROM threads
             WHERE id = ?1",
        )?;
        let mut msg_stmt = conn.prepare(
            "SELECT is_unread, is_draft, body_text, body_html
             FROM messages
             WHERE id = ?1",
        )?;

        for candidate in candidates.iter_mut() {
            let thread_row = thread_stmt
                .query_row(params![candidate.thread_id], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)? != 0,
                        row.get::<_, i64>(3)? != 0,
                        row.get::<_, i64>(4)? != 0,
                        row.get::<_, i64>(5)? != 0,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, Option<f64>>(8)?,
                    ))
                })
                .optional()?;

            if let Some((
                cat_id,
                sub_cat_id,
                needs_reply,
                thr_unread,
                thr_archived,
                thr_trashed,
                thr_subj,
                thr_snip,
                phishing_risk,
            )) = thread_row
            {
                candidate.category_id = cat_id;
                candidate.sub_category_id = sub_cat_id;
                candidate.needs_reply = needs_reply;
                candidate.thread_is_archived = thr_archived;
                candidate.thread_is_trashed = thr_trashed;
                candidate.phishing_risk = phishing_risk.filter(|v| v.is_finite());
                if !thr_unread {
                    candidate.is_unread = false;
                }
                if candidate.subject.trim().is_empty() && !thr_subj.trim().is_empty() {
                    candidate.subject = thr_subj;
                }
                if candidate.snippet.trim().is_empty() && !thr_snip.trim().is_empty() {
                    candidate.snippet = thr_snip;
                }
            } else {
                // Thread was deleted during sync/drain; never notify.
                candidate.thread_is_trashed = true;
            }

            if let Some((msg_unread, msg_draft, body_text, body_html)) = msg_stmt
                .query_row(params![candidate.message_id], |row| {
                    Ok((
                        row.get::<_, i64>(0)? != 0,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })
                .optional()?
            {
                candidate.is_unread = candidate.is_unread && msg_unread;
                candidate.is_draft = candidate.is_draft || msg_draft;
                if candidate.body_text.is_none() {
                    candidate.body_text = body_text;
                }
                if candidate.body_html.is_none() {
                    candidate.body_html = body_html;
                }
            }
        }
        Ok(())
    })
}

/// Returns `(thread_id, provider_thread_id)` pairs for threads that are locally archived
/// (and neither trashed nor spam, and without a pending/in-flight `unarchive` op) for the
/// one-time archive write-back repair job (#121).
pub fn list_locally_archived_for_repair(
    db: &Database,
    account_id: &str,
) -> Result<Vec<(String, String)>> {
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT t.id, t.provider_thread_id
             FROM threads t
             WHERE t.account_id = ?1
               AND t.is_archived = 1
               AND t.is_trashed = 0
               AND COALESCE(t.category_id, '') != ?2
               AND NOT EXISTS (
                   SELECT 1 FROM op_queue q
                   WHERE q.thread_id = t.id
                     AND q.status IN ('pending', 'in_flight', 'failed')
                     AND q.op_kind = 'unarchive'
               )
             ORDER BY t.last_message_at DESC, t.id ASC",
        )?;
        let rows = stmt.query_map(
            params![account_id, hearth_core::types::SPAM_CATEGORY_ID],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    })
}

/// Persists a batch of Sent backfill threads without ever firing desktop notifications.
///
/// When `merge_existing_labels` is `false` (Gmail, where each fetched thread carries the
/// complete thread state), delegates to [`upsert_fetched_threads_with_new_messages`].
/// When `merge_existing_labels` is `true` (IMAP Sent folder backfill), preserves existing
/// `INBOX` labels and thread flags on threads already synced from Inbox while merging
/// `SENT` labels, participants, and messages.
pub fn upsert_sent_backfill_threads(
    db: &Database,
    account_id: &str,
    fetched_threads: &[FetchedThread],
    merge_existing_labels: bool,
) -> Result<usize> {
    if fetched_threads.is_empty() {
        return Ok(0);
    }

    if !merge_existing_labels {
        let new_msgs = upsert_fetched_threads_with_new_messages(db, fetched_threads, &[])?;
        let ids: Vec<String> = new_msgs.into_iter().map(|m| m.message_id).collect();
        if !ids.is_empty() {
            let _ = mark_messages_notification_seen(
                db,
                account_id,
                &ids,
                &HashSet::new(),
                Utc::now(),
            );
        }
        return Ok(fetched_threads.len());
    }

    let mut seen_msg_ids: Vec<String> = Vec::new();
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        for ft in fetched_threads {
            let t = &ft.thread;

            let existing_participants: Vec<EmailAddress> = tx
                .query_row(
                    "SELECT participants_json FROM threads WHERE id = ?1",
                    params![t.id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .and_then(|raw| serde_json::from_str::<Vec<EmailAddress>>(&raw).ok())
                .unwrap_or_default();

            let mut merged_participants = existing_participants;
            let mut seen_emails: HashSet<String> = merged_participants
                .iter()
                .map(|p| p.email.trim().to_ascii_lowercase())
                .collect();
            for p in &t.participants {
                let norm = p.email.trim().to_ascii_lowercase();
                if !norm.is_empty() && seen_emails.insert(norm) {
                    merged_participants.push(p.clone());
                }
            }
            let participants_json = serde_json::to_string(&merged_participants)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;

            let snoozed_until = t.snoozed_until.map(|dt| dt.to_rfc3339());
            let last_message_at = t.last_message_at.to_rfc3339();
            let created_at = t.created_at.to_rfc3339();
            let updated_at = t.updated_at.to_rfc3339();

            tx.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, sub_category_id, sub_classification_source,
                    needs_reply, needs_reply_source,
                    is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    classification_source, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)
                 ON CONFLICT(id) DO UPDATE SET
                    participants_json = excluded.participants_json,
                    last_message_at = CASE
                        WHEN excluded.last_message_at > threads.last_message_at THEN excluded.last_message_at
                        ELSE threads.last_message_at
                    END,
                    updated_at = excluded.updated_at",
                params![
                    t.id,
                    t.account_id,
                    t.provider_thread_id,
                    t.subject,
                    t.snippet,
                    participants_json,
                    t.category_id,
                    t.sub_category_id,
                    t.sub_classification_source,
                    if t.needs_reply { 1 } else { 0 },
                    t.needs_reply_source,
                    if t.is_unread { 1 } else { 0 },
                    if t.is_starred { 1 } else { 0 },
                    if t.is_archived { 1 } else { 0 },
                    if t.is_trashed { 1 } else { 0 },
                    snoozed_until,
                    last_message_at,
                    t.message_count as i64,
                    t.ai_confidence,
                    t.ai_provider_id,
                    t.classification_source,
                    created_at,
                    updated_at,
                ],
            )?;

            for lbl in &ft.labels {
                let kind_str = match lbl.kind {
                    LabelKind::System => "system",
                    LabelKind::User => "user",
                    LabelKind::Category => "category",
                };
                tx.execute(
                    "INSERT INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(account_id, provider_label_id) DO UPDATE SET
                        name = excluded.name,
                        kind = excluded.kind,
                        color = COALESCE(excluded.color, labels.color)",
                    params![
                        lbl.id,
                        lbl.account_id,
                        lbl.provider_label_id,
                        lbl.name,
                        kind_str,
                        lbl.color,
                        lbl.created_at.to_rfc3339(),
                    ],
                )?;
            }

            let mut merged_label_ids: Vec<String> = Vec::new();
            let mut seen_labels: HashSet<String> = HashSet::new();
            for lbl in &ft.labels {
                if seen_labels.insert(lbl.provider_label_id.clone()) {
                    merged_label_ids.push(lbl.provider_label_id.clone());
                }
            }
            for provider_label_id in &t.label_ids {
                if seen_labels.insert(provider_label_id.clone()) {
                    merged_label_ids.push(provider_label_id.clone());
                }
            }
            for msg in &ft.messages {
                for provider_label_id in &msg.label_ids {
                    if seen_labels.insert(provider_label_id.clone()) {
                        merged_label_ids.push(provider_label_id.clone());
                    }
                }
            }
            if seen_labels.insert("SENT".to_string()) {
                merged_label_ids.push("SENT".to_string());
            }

            for provider_label_id in &merged_label_ids {
                let kind_str = if provider_label_id.starts_with("CATEGORY_") {
                    "category"
                } else if matches!(
                    provider_label_id.as_str(),
                    "INBOX"
                        | "SENT"
                        | "TRASH"
                        | "SPAM"
                        | "DRAFT"
                        | "UNREAD"
                        | "STARRED"
                        | "IMPORTANT"
                        | "CHAT"
                ) {
                    "system"
                } else {
                    "user"
                };
                let fallback_label_id = format!("{}:{provider_label_id}", t.account_id);
                tx.execute(
                    "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                     VALUES (?1, ?2, ?3, ?3, ?4, NULL, ?5)",
                    params![
                        fallback_label_id,
                        t.account_id,
                        provider_label_id,
                        kind_str,
                        updated_at,
                    ],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO thread_labels (thread_id, label_id)
                     SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3",
                    params![t.id, t.account_id, provider_label_id],
                )?;
            }

            for msg in &ft.messages {
                let mut target_msg_id = msg.id.clone();
                let mut matched_by_rfc_id = false;
                let exists_directly: bool = tx
                    .query_row(
                        "SELECT 1 FROM messages
                          WHERE id = ?1 OR (account_id = ?2 AND provider_message_id = ?3)
                         LIMIT 1",
                        params![msg.id, msg.account_id, msg.provider_message_id],
                        |_| Ok(()),
                    )
                    .optional()?
                    .is_some();
                if !exists_directly {
                    if let Some(canon_rfc_id) =
                        hearth_core::extract_canonical_message_id(msg.headers_json.as_ref())
                    {
                        if let Some(existing_id) = find_existing_message_by_rfc_id(
                            &tx,
                            &msg.account_id,
                            &msg.thread_id,
                            &canon_rfc_id,
                        )? {
                            target_msg_id = existing_id;
                            matched_by_rfc_id = true;
                        }
                    }
                }

                let from_json = serde_json::to_string(&msg.from_addr)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let to_json = serde_json::to_string(&msg.to_addrs)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let cc_json = serde_json::to_string(&msg.cc_addrs)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let bcc_json = serde_json::to_string(&msg.bcc_addrs)
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;
                let headers_json = msg
                    .headers_json
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| HearthError::Serialization(e.to_string()))?;

                let search_text = hearth_core::extract_searchable_body(
                    msg.body_text.as_deref(),
                    msg.body_html.as_deref(),
                );

                if matched_by_rfc_id {
                    tx.execute(
                        "UPDATE messages SET
                            subject = CASE WHEN ?2 != '' THEN ?2 ELSE subject END,
                            snippet = CASE WHEN ?3 != '' THEN ?3 ELSE snippet END,
                            body_text = COALESCE(?4, body_text),
                            body_html = COALESCE(?5, body_html),
                            search_text = CASE
                                WHEN ?6 != '' THEN ?6
                                ELSE COALESCE(search_text, ?6)
                            END,
                            has_attachments = CASE WHEN ?7 = 1 THEN 1 ELSE has_attachments END,
                            headers_json = COALESCE(headers_json, ?8)
                         WHERE id = ?1",
                        params![
                            target_msg_id,
                            msg.subject,
                            msg.snippet,
                            msg.body_text,
                            msg.body_html,
                            search_text,
                            if msg.has_attachments { 1 } else { 0 },
                            headers_json,
                        ],
                    )?;
                } else {
                    tx.execute(
                        "INSERT INTO messages (
                            id, thread_id, account_id, provider_message_id,
                            from_json, to_json, cc_json, bcc_json,
                            subject, snippet, body_text, body_html, search_text,
                            sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                         ON CONFLICT(id) DO UPDATE SET
                            subject = excluded.subject,
                            snippet = excluded.snippet,
                            body_text = COALESCE(excluded.body_text, messages.body_text),
                            body_html = COALESCE(excluded.body_html, messages.body_html),
                            search_text = CASE
                                WHEN excluded.search_text != '' THEN excluded.search_text
                                ELSE COALESCE(messages.search_text, excluded.search_text)
                            END,
                            has_attachments = CASE
                                WHEN excluded.has_attachments = 1 THEN 1
                                WHEN excluded.body_text IS NULL AND excluded.body_html IS NULL THEN messages.has_attachments
                                ELSE excluded.has_attachments
                            END,
                            headers_json = COALESCE(excluded.headers_json, messages.headers_json)",
                        params![
                            target_msg_id,
                            msg.thread_id,
                            msg.account_id,
                            msg.provider_message_id,
                            from_json,
                            to_json,
                            cc_json,
                            bcc_json,
                            msg.subject,
                            msg.snippet,
                            msg.body_text,
                            msg.body_html,
                            search_text,
                            msg.sent_at.to_rfc3339(),
                            if msg.is_unread { 1 } else { 0 },
                            if msg.is_draft { 1 } else { 0 },
                            if msg.has_attachments { 1 } else { 0 },
                            headers_json,
                            msg.created_at.to_rfc3339(),
                        ],
                    )?;
                }

                let mut msg_labels = msg.label_ids.clone();
                if !msg_labels.iter().any(|l| l.eq_ignore_ascii_case("SENT")) {
                    msg_labels.push("SENT".to_string());
                }
                for provider_label_id in &msg_labels {
                    let trimmed = provider_label_id.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let kind_str = if trimmed.starts_with("CATEGORY_") {
                        "category"
                    } else if matches!(
                        trimmed,
                        "INBOX"
                            | "SENT"
                            | "TRASH"
                            | "SPAM"
                            | "DRAFT"
                            | "UNREAD"
                            | "STARRED"
                            | "IMPORTANT"
                            | "CHAT"
                    ) {
                        "system"
                    } else {
                        "user"
                    };
                    let fallback_label_id = format!("{}:{trimmed}", msg.account_id);
                    tx.execute(
                        "INSERT OR IGNORE INTO labels (id, account_id, provider_label_id, name, kind, color, created_at)
                         VALUES (?1, ?2, ?3, ?3, ?4, NULL, ?5)",
                        params![
                            fallback_label_id,
                            msg.account_id,
                            trimmed,
                            kind_str,
                            updated_at,
                        ],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO message_labels (message_id, label_id)
                         SELECT ?1, id FROM labels WHERE account_id = ?2 AND provider_label_id = ?3",
                        params![target_msg_id, msg.account_id, trimmed],
                    )?;
                }
                seen_msg_ids.push(target_msg_id);
            }

            tx.execute(
                "UPDATE threads
                 SET message_count = COALESCE(
                     NULLIF((SELECT COUNT(*) FROM messages WHERE thread_id = ?1), 0),
                     message_count
                 )
                 WHERE id = ?1",
                params![t.id],
            )?;
        }

        let upserted_thread_ids: Vec<String> = fetched_threads
            .iter()
            .map(|ft| ft.thread.id.clone())
            .collect();
        hearth_core::index_threads_conn(&tx, &upserted_thread_ids)?;

        tx.commit()?;
        Ok(())
    })?;

    if !seen_msg_ids.is_empty() {
        let _ = mark_messages_notification_seen(
            db,
            account_id,
            &seen_msg_ids,
            &HashSet::new(),
            Utc::now(),
        );
    }

    Ok(fetched_threads.len())
}
