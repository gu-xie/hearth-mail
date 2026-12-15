//! Per-folder IMAP sync cursor (`UIDVALIDITY:UIDNEXT`) serialized into `account.sync_cursor`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Per-folder `UIDVALIDITY:UIDNEXT` bookmark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FolderCursor {
    pub uid_validity: u32,
    pub uid_next: u32,
}

impl FolderCursor {
    pub fn encode(&self) -> String {
        format!("{}:{}", self.uid_validity, self.uid_next)
    }

    pub fn parse(raw: &str) -> Option<Self> {
        let (v, n) = raw.trim().split_once(':')?;
        Some(Self {
            uid_validity: v.parse().ok()?,
            uid_next: n.parse().ok()?,
        })
    }
}

/// Multi-folder IMAP sync cursor stored cleanly as compact JSON inside `account.sync_cursor`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapSyncCursor {
    #[serde(default = "default_version")]
    pub v: u8,
    /// Map of IMAP mailbox name -> `"UIDVALIDITY:UIDNEXT"`.
    #[serde(default)]
    pub folders: BTreeMap<String, String>,
}

fn default_version() -> u8 {
    1
}

impl ImapSyncCursor {
    pub fn new() -> Self {
        Self {
            v: 1,
            folders: BTreeMap::new(),
        }
    }

    /// Parses an existing `account.sync_cursor` value.
    ///
    /// If the previous cursor belonged to a Gmail API OAuth account (plain numeric `historyId`),
    /// returns an empty `ImapSyncCursor` so the first IMAP sync performs a clean capped initial sync.
    pub fn parse_or_empty(raw: Option<&str>) -> Self {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::new();
        };
        if !trimmed.starts_with('{') {
            return Self::new();
        }
        serde_json::from_str(trimmed).unwrap_or_else(|_| Self::new())
    }

    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| r#"{"v":1,"folders":{}}"#.to_string())
    }

    pub fn get(&self, folder: &str) -> Option<FolderCursor> {
        self.folders.get(folder).and_then(|s| FolderCursor::parse(s))
    }

    pub fn set(&mut self, folder: impl Into<String>, cursor: FolderCursor) {
        self.folders.insert(folder.into(), cursor.encode());
    }

    pub fn is_empty(&self) -> bool {
        self.folders.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_multi_folder_cursor_and_handles_legacy_gmail_history_id() {
        let mut cursor = ImapSyncCursor::new();
        cursor.set(
            "INBOX",
            FolderCursor {
                uid_validity: 1001,
                uid_next: 42,
            },
        );
        cursor.set(
            "[Gmail]/Spam",
            FolderCursor {
                uid_validity: 2002,
                uid_next: 7,
            },
        );
        let serialized = cursor.to_json_string();
        assert!(serialized.contains("1001:42"));
        assert!(serialized.contains("2002:7"));

        let parsed = ImapSyncCursor::parse_or_empty(Some(&serialized));
        assert_eq!(parsed, cursor);
        assert_eq!(
            parsed.get("INBOX"),
            Some(FolderCursor {
                uid_validity: 1001,
                uid_next: 42,
            })
        );

        // Legacy Gmail API numeric historyId resets cleanly for Switch-to-app-password.
        let from_legacy = ImapSyncCursor::parse_or_empty(Some("9876543"));
        assert!(from_legacy.is_empty());
    }
}
