use std::collections::HashSet;

use chrono::{DateTime, Utc};
use hearth_core::{
    Account, Database, EmailAddress, FetchedThread, HearthError, LabelKind, MailProviderKind,
    Message, NetworkLogEntry, NetworkLogPurpose, Result, Thread,
};
use rusqlite::{params, OptionalExtension};

pub fn upsert_account(db: &Database, account: &Account) -> Result<()> {
    let provider_str = match account.provider {
        MailProviderKind::Gmail => "gmail",
        MailProviderKind::Outlook => "outlook",
    };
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
        let affected = conn.execute("DELETE FROM accounts WHERE id = ?1", params![account_id])?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "account '{account_id}' not found"
            )));
        }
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

pub fn resolve_category_id(db: &Database, slug_or_id: &str) -> Result<Option<String>> {
    let trimmed = slug_or_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let categories = db.list_categories()?;
    Ok(categories
        .into_iter()
        .find(|c| c.id == trimmed || c.slug == trimmed)
        .map(|c| c.id))
}

pub fn upsert_fetched_threads(
    db: &Database,
    fetched_threads: &[FetchedThread],
    deleted_thread_ids: &[String],
) -> Result<()> {
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;

        for deleted_id in deleted_thread_ids {
            tx.execute(
                "DELETE FROM threads WHERE id = ?1 OR provider_thread_id = ?1",
                params![deleted_id],
            )?;
        }

        for ft in fetched_threads {
            let t = &ft.thread;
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
                    "SELECT id FROM categories WHERE id = ?1 OR slug = ?1",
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
            let clear_gmail_spam_on_inbox: i64 = if !has_gmail_spam && has_gmail_inbox { 1 } else { 0 };

            let participants_json = serde_json::to_string(&t.participants)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            let snoozed_until = t.snoozed_until.map(|dt| dt.to_rfc3339());
            let last_message_at = t.last_message_at.to_rfc3339();
            let created_at = t.created_at.to_rfc3339();
            let updated_at = t.updated_at.to_rfc3339();

            tx.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                 ON CONFLICT(id) DO UPDATE SET
                    subject = excluded.subject,
                    snippet = excluded.snippet,
                    participants_json = excluded.participants_json,
                    category_id = CASE
                        WHEN excluded.category_id = 'cat-spam' THEN 'cat-spam'
                        WHEN threads.category_id = 'cat-spam'
                             AND (threads.ai_provider_id IS NULL OR threads.ai_provider_id = 'gmail-spam')
                             AND ?19 = 1 THEN excluded.category_id
                        ELSE COALESCE(threads.category_id, excluded.category_id)
                    END,
                    is_unread = excluded.is_unread,
                    is_starred = excluded.is_starred,
                    is_archived = excluded.is_archived,
                    is_trashed = excluded.is_trashed,
                    snoozed_until = excluded.snoozed_until,
                    last_message_at = excluded.last_message_at,
                    message_count = excluded.message_count,
                    ai_confidence = COALESCE(threads.ai_confidence, excluded.ai_confidence),
                    ai_provider_id = CASE
                        WHEN threads.category_id = 'cat-spam'
                             AND threads.ai_provider_id = 'gmail-spam'
                             AND ?19 = 1 THEN excluded.ai_provider_id
                        ELSE COALESCE(threads.ai_provider_id, excluded.ai_provider_id)
                    END,
                    updated_at = excluded.updated_at",
                params![
                    t.id,
                    t.account_id,
                    t.provider_thread_id,
                    t.subject,
                    t.snippet,
                    participants_json,
                    resolved_cat,
                    if t.is_unread { 1 } else { 0 },
                    if t.is_starred { 1 } else { 0 },
                    if effective_is_archived { 1 } else { 0 },
                    if t.is_trashed { 1 } else { 0 },
                    snoozed_until,
                    last_message_at,
                    t.message_count as i64,
                    t.ai_confidence,
                    t.ai_provider_id,
                    created_at,
                    updated_at,
                    clear_gmail_spam_on_inbox,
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

            if !effective_label_ids.is_empty() {
                tx.execute(
                    "DELETE FROM thread_labels WHERE thread_id = ?1",
                    params![t.id],
                )?;
                for provider_label_id in &effective_label_ids {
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

            for msg in &ft.messages {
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

                tx.execute(
                    "INSERT INTO messages (
                        id, thread_id, account_id, provider_message_id,
                        from_json, to_json, cc_json, bcc_json,
                        subject, snippet, body_text, body_html,
                        sent_at, is_unread, is_draft, has_attachments, headers_json, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                     ON CONFLICT(id) DO UPDATE SET
                        subject = excluded.subject,
                        snippet = excluded.snippet,
                        body_text = COALESCE(excluded.body_text, messages.body_text),
                        body_html = COALESCE(excluded.body_html, messages.body_html),
                        is_unread = excluded.is_unread,
                        is_draft = excluded.is_draft,
                        has_attachments = excluded.has_attachments,
                        headers_json = COALESCE(excluded.headers_json, messages.headers_json)",
                    params![
                        msg.id,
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
                        msg.sent_at.to_rfc3339(),
                        if msg.is_unread { 1 } else { 0 },
                        if msg.is_draft { 1 } else { 0 },
                        if msg.has_attachments { 1 } else { 0 },
                        headers_json,
                        msg.created_at.to_rfc3339(),
                    ],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    })
}

pub fn get_fetched_thread(db: &Database, thread_id: &str) -> Result<FetchedThread> {
    db.with_connection(|conn| {
        let mut thread: Thread = conn
            .query_row(
                "SELECT id, account_id, provider_thread_id, subject, snippet, participants_json,
                        category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                        last_message_at, message_count, ai_confidence, ai_provider_id, created_at, updated_at
                 FROM threads
                 WHERE id = ?1",
                params![thread_id],
                |row| {
                    let participants_raw: String = row.get(5)?;
                    let participants: Vec<EmailAddress> = serde_json::from_str(&participants_raw)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                5,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?;
                    let snoozed_until: Option<String> = row.get(11)?;
                    let last_message_at: String = row.get(12)?;
                    let created_at: String = row.get(16)?;
                    let updated_at: String = row.get(17)?;
                    Ok(Thread {
                        id: row.get(0)?,
                        account_id: row.get(1)?,
                        provider_thread_id: row.get(2)?,
                        subject: row.get(3)?,
                        snippet: row.get(4)?,
                        participants,
                        category_id: row.get(6)?,
                        is_unread: row.get::<_, i64>(7)? != 0,
                        is_starred: row.get::<_, i64>(8)? != 0,
                        is_archived: row.get::<_, i64>(9)? != 0,
                        is_trashed: row.get::<_, i64>(10)? != 0,
                        snoozed_until: snoozed_until.as_deref().map(parse_rfc3339).transpose()?,
                        last_message_at: parse_rfc3339(&last_message_at)?,
                        message_count: row.get::<_, i64>(13)? as u32,
                        label_ids: Vec::new(),
                        ai_confidence: row.get(14)?,
                        ai_provider_id: row.get(15)?,
                        created_at: parse_rfc3339(&created_at)?,
                        updated_at: parse_rfc3339(&updated_at)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| HearthError::NotFound(format!("thread '{thread_id}' not found")))?;

        let mut label_stmt = conn.prepare(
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

        let mut msg_stmt = conn.prepare(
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

pub fn update_thread_classification(
    db: &Database,
    thread_id: &str,
    category_slug_or_id: Option<&str>,
    confidence: f64,
    provider_id: &str,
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
    let is_spam = resolved_cat.as_deref() == Some(hearth_core::types::SPAM_CATEGORY_ID);
    let now = Utc::now().to_rfc3339();
    db.with_connection(|conn| {
        let account_id: Option<String> = conn
            .query_row(
                "SELECT account_id FROM threads WHERE id = ?1",
                params![thread_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(account_id) = account_id else {
            return Ok(None);
        };
        if is_spam {
            conn.execute(
                "UPDATE threads
                 SET category_id = ?2,
                     is_archived = 0,
                     ai_confidence = ?3,
                     ai_provider_id = ?4,
                     updated_at = ?5
                 WHERE id = ?1",
                params![thread_id, resolved_cat, confidence, effective_provider_id, now],
            )?;
        } else {
            conn.execute(
                "UPDATE threads
                 SET category_id = ?2,
                     ai_confidence = ?3,
                     ai_provider_id = ?4,
                     updated_at = ?5
                 WHERE id = ?1",
                params![thread_id, resolved_cat, confidence, effective_provider_id, now],
            )?;
        }
        Ok(Some((account_id, resolved_cat)))
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadClassificationCandidate {
    pub thread_id: String,
    pub account_id: String,
    pub subject: String,
    pub body_excerpt: String,
}

pub fn list_threads_for_classification(
    db: &Database,
    account_id: Option<&str>,
    only_unevaluated: bool,
    reclassify_all: bool,
    limit: usize,
) -> Result<Vec<ThreadClassificationCandidate>> {
    // When `!reclassify_all`, NEVER re-evaluate threads already stamped with `ai_provider_id`
    // (including threads evaluated and left in Other with `category_id IS NULL`).
    let _ = only_unevaluated;
    let category_filter = if reclassify_all {
        ""
    } else {
        "AND t.category_id IS NULL AND t.ai_provider_id IS NULL"
    };

    let sql = format!(
        "SELECT
            t.id,
            t.account_id,
            t.subject,
            COALESCE(
                NULLIF(TRIM(m.body_text), ''),
                NULLIF(TRIM(m.snippet), ''),
                NULLIF(TRIM(t.snippet), ''),
                ''
            ) AS raw_text,
            COALESCE(m.body_html, '') AS raw_html
         FROM threads t
         LEFT JOIN messages m ON m.id = (
            SELECT m2.id
            FROM messages m2
            WHERE m2.thread_id = t.id
            ORDER BY m2.sent_at DESC, m2.rowid DESC
            LIMIT 1
         )
         WHERE t.is_trashed = 0
           AND t.is_archived = 0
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
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![account_id, limit_i64], |row| {
            let thread_id: String = row.get(0)?;
            let account_id: String = row.get(1)?;
            let subject: String = row.get(2)?;
            let raw_text: String = row.get(3)?;
            let raw_html: String = row.get(4)?;
            let source = if raw_text.trim().is_empty() && !raw_html.trim().is_empty() {
                strip_html_tags(&raw_html)
            } else {
                raw_text
            };
            Ok(ThreadClassificationCandidate {
                thread_id,
                account_id,
                subject,
                body_excerpt: truncate_chars(&source, 1200),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    })
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    let mut last_was_space = true;
    for ch in input.chars() {
        match ch {
            '<' => {
                in_tag = true;
                if !last_was_space {
                    out.push(' ');
                    last_was_space = true;
                }
            }
            '>' => {
                in_tag = false;
            }
            _ if in_tag => {}
            c if c.is_whitespace() => {
                if !last_was_space {
                    out.push(' ');
                    last_was_space = true;
                }
            }
            c => {
                out.push(c);
                last_was_space = false;
            }
        }
    }
    out.trim().to_string()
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
                    bytes_sent, bytes_received, duration_ms, user_approved, error, created_at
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
            let created_at: String = row.get(12)?;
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
