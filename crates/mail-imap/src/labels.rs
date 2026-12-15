//! Explicit Gmail `X-GM-LABELS` and Generic IMAP folder/flag <-> Hearth label mapping.

use std::collections::HashSet;

use hearth_core::{LabelKind, GMAIL_SPAM_LABEL};

/// Canonical special-use folder roles discovered via RFC 6154 `LIST` or provider fallbacks.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SpecialFolders {
    pub inbox: String,
    pub sent: Option<String>,
    pub trash: Option<String>,
    pub junk: Option<String>,
    pub all_mail: Option<String>,
    pub archive: Option<String>,
    pub drafts: Option<String>,
}

impl SpecialFolders {
    pub fn with_default_inbox() -> Self {
        Self {
            inbox: "INBOX".to_string(),
            ..Self::default()
        }
    }
}

/// Raw mailbox entry returned by IMAP `LIST "" "*"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImapMailbox {
    pub name: String,
    pub attributes: Vec<String>,
    pub delimiter: Option<String>,
}

impl ImapMailbox {
    pub fn has_attr(&self, attr: &str) -> bool {
        self.attributes
            .iter()
            .any(|a| a.eq_ignore_ascii_case(attr))
    }

    pub fn is_selectable(&self) -> bool {
        !self.has_attr("\\Noselect") && !self.has_attr("\\NonExistent")
    }
}

/// Resolves special-use folders from an IMAP `LIST "" "*"` response using RFC 6154 attributes
/// first, with well-known Gmail / iCloud / Fastmail / Yahoo / standard fallbacks.
pub fn discover_special_folders(mailboxes: &[ImapMailbox]) -> SpecialFolders {
    let mut out = SpecialFolders::with_default_inbox();

    // Pass 1: RFC 6154 special-use attributes.
    for mb in mailboxes {
        if !mb.is_selectable() {
            continue;
        }
        if mb.name.eq_ignore_ascii_case("INBOX") || mb.has_attr("\\Inbox") {
            out.inbox = mb.name.clone();
        }
        if out.sent.is_none() && mb.has_attr("\\Sent") {
            out.sent = Some(mb.name.clone());
        }
        if out.trash.is_none() && mb.has_attr("\\Trash") {
            out.trash = Some(mb.name.clone());
        }
        if out.junk.is_none() && (mb.has_attr("\\Junk") || mb.has_attr("\\Spam")) {
            out.junk = Some(mb.name.clone());
        }
        if out.all_mail.is_none() && mb.has_attr("\\All") {
            out.all_mail = Some(mb.name.clone());
        }
        if out.archive.is_none() && mb.has_attr("\\Archive") {
            out.archive = Some(mb.name.clone());
        }
        if out.drafts.is_none() && mb.has_attr("\\Drafts") {
            out.drafts = Some(mb.name.clone());
        }
    }

    // Pass 2: Name-based fallbacks when a server does not emit RFC 6154 attributes.
    for mb in mailboxes {
        if !mb.is_selectable() {
            continue;
        }
        let lower = mb.name.to_ascii_lowercase();
        if out.all_mail.is_none()
            && matches!(lower.as_str(), "[gmail]/all mail" | "[google mail]/all mail")
        {
            out.all_mail = Some(mb.name.clone());
        }
        if out.sent.is_none()
            && matches!(
                lower.as_str(),
                "[gmail]/sent mail"
                    | "[google mail]/sent mail"
                    | "sent"
                    | "sent messages"
                    | "sent items"
                    | "inbox.sent"
            )
        {
            out.sent = Some(mb.name.clone());
        }
        if out.trash.is_none()
            && matches!(
                lower.as_str(),
                "[gmail]/trash"
                    | "[google mail]/trash"
                    | "[gmail]/bin"
                    | "trash"
                    | "deleted messages"
                    | "deleted items"
                    | "inbox.trash"
            )
        {
            out.trash = Some(mb.name.clone());
        }
        if out.junk.is_none()
            && matches!(
                lower.as_str(),
                "[gmail]/spam"
                    | "[google mail]/spam"
                    | "junk"
                    | "junk e-mail"
                    | "junk mail"
                    | "spam"
                    | "bulk mail"
                    | "bulk"
                    | "inbox.junk"
                    | "inbox.spam"
            )
        {
            out.junk = Some(mb.name.clone());
        }
        if out.archive.is_none()
            && matches!(lower.as_str(), "archive" | "archives" | "inbox.archive")
        {
            out.archive = Some(mb.name.clone());
        }
        if out.drafts.is_none()
            && matches!(
                lower.as_str(),
                "[gmail]/drafts" | "[google mail]/drafts" | "drafts" | "draft" | "inbox.drafts"
            )
        {
            out.drafts = Some(mb.name.clone());
        }
    }

    out
}

/// Maps a single Gmail `X-GM-LABELS` token (e.g. `\Inbox`, `\Spam`, `"Work"`) to Hearth's
/// canonical label ID (matching `GmailProvider` conventions).
pub fn gmail_xgm_label_to_hearth(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replace("\\\\", "\\");
    match normalized.to_ascii_lowercase().as_str() {
        "\\inbox" | "inbox" => Some("INBOX".to_string()),
        "\\starred" | "starred" => Some("STARRED".to_string()),
        "\\sent" | "[gmail]/sent mail" | "[google mail]/sent mail" => Some("SENT".to_string()),
        "\\trash" | "[gmail]/trash" | "[google mail]/trash" => Some("TRASH".to_string()),
        "\\spam" | "\\junk" | "[gmail]/spam" | "[google mail]/spam" => {
            Some(GMAIL_SPAM_LABEL.to_string())
        }
        "\\draft" | "\\drafts" | "[gmail]/drafts" | "[google mail]/drafts" => {
            Some("DRAFT".to_string())
        }
        "\\important" => Some("IMPORTANT".to_string()),
        "\\all" | "\\allmail" | "[gmail]/all mail" | "[google mail]/all mail" | "\\muted" => None,
        _ => Some(normalized),
    }
}

/// Maps a Hearth label ID (e.g. `"INBOX"`, `"SPAM"`, `"Work"`) back to the Gmail `X-GM-LABELS`
/// token accepted by `UID STORE ±X-GM-LABELS (...)`.
pub fn hearth_label_to_gmail_xgm(label: &str) -> String {
    match label.trim().to_ascii_uppercase().as_str() {
        "INBOX" => "\\Inbox".to_string(),
        "STARRED" => "\\Starred".to_string(),
        "SENT" => "\\Sent".to_string(),
        "TRASH" => "\\Trash".to_string(),
        "SPAM" | "JUNK" => "\\Spam".to_string(),
        "DRAFT" | "DRAFTS" => "\\Draft".to_string(),
        "IMPORTANT" => "\\Important".to_string(),
        _ => format_imap_label_token(label.trim()),
    }
}

/// Quotes a Gmail label token when needed for IMAP `STORE X-GM-LABELS`.
fn format_imap_label_token(token: &str) -> String {
    if token.starts_with('\\') && !token.contains(' ') {
        return token.to_string();
    }
    let escaped = token.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Combines IMAP `FLAGS`, folder role, and optional Gmail `X-GM-LABELS` into Hearth's
/// canonical message `label_ids` (matching `GmailProvider`: `INBOX`, `UNREAD`, `STARRED`,
/// `SENT`, `TRASH`, `SPAM`, `DRAFT`, `IMPORTANT`, plus user labels).
pub fn derive_message_labels(
    folder: &str,
    special: &SpecialFolders,
    flags: &[String],
    gmail_labels: Option<&[String]>,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |lbl: String| {
        if seen.insert(lbl.clone()) {
            out.push(lbl);
        }
    };

    let is_seen = flags.iter().any(|f| f.eq_ignore_ascii_case("\\Seen"));
    let is_flagged = flags.iter().any(|f| f.eq_ignore_ascii_case("\\Flagged"));
    let is_draft = flags.iter().any(|f| f.eq_ignore_ascii_case("\\Draft"));

    if !is_seen {
        push("UNREAD".to_string());
    }
    if is_flagged {
        push("STARRED".to_string());
    }
    if is_draft {
        push("DRAFT".to_string());
    }

    if let Some(xgm) = gmail_labels {
        for raw in xgm {
            if let Some(mapped) = gmail_xgm_label_to_hearth(raw) {
                push(mapped);
            }
        }
    }

    // Folder-derived system labels (critical for Generic IMAP and as reinforcement for Gmail).
    if folder.eq_ignore_ascii_case(&special.inbox) || folder.eq_ignore_ascii_case("INBOX") {
        // In Gmail mode, trust explicit X-GM-LABELS if present (a message in All Mail may not have \Inbox),
        // but when fetched directly from INBOX without X-GM-LABELS, definitely tag INBOX.
        if gmail_labels.is_none() {
            push("INBOX".to_string());
        }
    } else if special
        .junk
        .as_deref()
        .is_some_and(|j| j.eq_ignore_ascii_case(folder))
    {
        push(GMAIL_SPAM_LABEL.to_string());
    } else if special
        .trash
        .as_deref()
        .is_some_and(|t| t.eq_ignore_ascii_case(folder))
    {
        push("TRASH".to_string());
    } else if special
        .sent
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case(folder))
    {
        push("SENT".to_string());
    } else if special
        .drafts
        .as_deref()
        .is_some_and(|d| d.eq_ignore_ascii_case(folder))
    {
        push("DRAFT".to_string());
    }

    out
}

pub fn classify_label_kind(label_id: &str) -> LabelKind {
    if label_id.starts_with("CATEGORY_") {
        LabelKind::Category
    } else if matches!(
        label_id,
        "INBOX" | "SENT" | "TRASH" | "SPAM" | "DRAFT" | "UNREAD" | "STARRED" | "IMPORTANT" | "CHAT"
    ) {
        LabelKind::System
    } else {
        LabelKind::User
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_gmail_xgm_labels_explicitly() {
        assert_eq!(gmail_xgm_label_to_hearth("\\Inbox").as_deref(), Some("INBOX"));
        assert_eq!(
            gmail_xgm_label_to_hearth("\\Starred").as_deref(),
            Some("STARRED")
        );
        assert_eq!(gmail_xgm_label_to_hearth("\\Sent").as_deref(), Some("SENT"));
        assert_eq!(
            gmail_xgm_label_to_hearth("\\Trash").as_deref(),
            Some("TRASH")
        );
        assert_eq!(gmail_xgm_label_to_hearth("\\Spam").as_deref(), Some("SPAM"));
        assert_eq!(gmail_xgm_label_to_hearth("\\Junk").as_deref(), Some("SPAM"));
        assert_eq!(
            gmail_xgm_label_to_hearth("\\Draft").as_deref(),
            Some("DRAFT")
        );
        assert_eq!(
            gmail_xgm_label_to_hearth("\\Important").as_deref(),
            Some("IMPORTANT")
        );
        assert_eq!(gmail_xgm_label_to_hearth("\\All"), None);
        assert_eq!(
            gmail_xgm_label_to_hearth("\"Projects/2026\"").as_deref(),
            Some("Projects/2026")
        );

        assert_eq!(hearth_label_to_gmail_xgm("INBOX"), "\\Inbox");
        assert_eq!(hearth_label_to_gmail_xgm("SPAM"), "\\Spam");
        assert_eq!(hearth_label_to_gmail_xgm("Projects"), "\"Projects\"");
    }

    #[test]
    fn discovers_special_folders_from_rfc6154_and_fallbacks() {
        let mailboxes = vec![
            ImapMailbox {
                name: "INBOX".into(),
                attributes: vec!["\\HasNoChildren".into()],
                delimiter: Some("/".into()),
            },
            ImapMailbox {
                name: "Junk".into(),
                attributes: vec!["\\Junk".into()],
                delimiter: Some("/".into()),
            },
            ImapMailbox {
                name: "Deleted Messages".into(),
                attributes: vec!["\\Trash".into()],
                delimiter: Some("/".into()),
            },
            ImapMailbox {
                name: "Sent Messages".into(),
                attributes: vec!["\\Sent".into()],
                delimiter: Some("/".into()),
            },
            ImapMailbox {
                name: "Archive".into(),
                attributes: vec!["\\Archive".into()],
                delimiter: Some("/".into()),
            },
        ];
        let special = discover_special_folders(&mailboxes);
        assert_eq!(special.inbox, "INBOX");
        assert_eq!(special.junk.as_deref(), Some("Junk"));
        assert_eq!(special.trash.as_deref(), Some("Deleted Messages"));
        assert_eq!(special.sent.as_deref(), Some("Sent Messages"));
        assert_eq!(special.archive.as_deref(), Some("Archive"));
    }
}
