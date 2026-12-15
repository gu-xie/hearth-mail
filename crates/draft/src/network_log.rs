use std::sync::{Arc, Mutex};

use chrono::Utc;
use hearth_core::{Database, NetworkLogEntry, NetworkLogPurpose, Result};
use uuid::Uuid;

/// Sink for recording every outbound HTTP request made by drafting providers.
///
/// HARD RULE #2 & #3: Never log API keys, bearer tokens, or email bodies.
pub trait NetworkLogSink: Send + Sync {
    fn record(&self, entry: NetworkLogEntry) -> Result<()>;
}

/// SQLite-backed `NetworkLogSink` writing to `network_log`.
#[derive(Clone)]
pub struct SqliteNetworkLogSink {
    db: Database,
}

impl SqliteNetworkLogSink {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn database(&self) -> &Database {
        &self.db
    }
}

impl NetworkLogSink for SqliteNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        self.db.insert_network_log(&entry)
    }
}

/// Thread-safe in-memory `NetworkLogSink` for unit tests.
#[derive(Debug, Default)]
pub struct InMemoryNetworkLogSink {
    entries: Mutex<Vec<NetworkLogEntry>>,
}

impl InMemoryNetworkLogSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn entries(&self) -> Vec<NetworkLogEntry> {
        self.entries
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn len(&self) -> usize {
        self.entries
            .lock()
            .map(|guard| guard.len())
            .unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl NetworkLogSink for InMemoryNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        if let Ok(mut guard) = self.entries.lock() {
            guard.push(entry);
        }
        Ok(())
    }
}

/// Shared `Arc<dyn NetworkLogSink>` helper for SQLite.
pub fn sqlite_network_log_sink(db: Database) -> Arc<dyn NetworkLogSink> {
    Arc::new(SqliteNetworkLogSink::new(db))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_draft_network_log_entry(
    provider_id: &str,
    method: &str,
    host: &str,
    path: &str,
    status_code: Option<u16>,
    bytes_sent: u64,
    bytes_received: u64,
    duration_ms: u64,
    user_approved: bool,
    error: Option<String>,
) -> NetworkLogEntry {
    NetworkLogEntry {
        id: Uuid::new_v4().to_string(),
        purpose: NetworkLogPurpose::Draft,
        provider_id: provider_id.to_string(),
        method: method.to_string(),
        host: host.to_string(),
        path: path.to_string(),
        status_code,
        bytes_sent,
        bytes_received,
        duration_ms,
        user_approved,
        error,
        throttled: false,
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    }
}
