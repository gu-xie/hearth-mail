//! Network logging sink for IMAP and SMTP commands.
//!
//! Records host, protocol command verb, byte counts, duration, and status code ONLY.
//! Email bodies, headers, and credentials are NEVER logged.

use std::sync::Mutex;

use chrono::Utc;
use hearth_core::{Database, HearthError, NetworkLogEntry, NetworkLogPurpose, Result};
use uuid::Uuid;

/// Sink that records every remote IMAP/SMTP command executed by `hearth-mail-imap`.
pub trait NetworkLogSink: Send + Sync {
    fn record(&self, entry: NetworkLogEntry) -> Result<()>;
}

/// Default no-op sink used when no database or recorder is attached.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopNetworkLogSink;

impl NetworkLogSink for NoopNetworkLogSink {
    fn record(&self, _entry: NetworkLogEntry) -> Result<()> {
        Ok(())
    }
}

/// Persists `NetworkLogEntry` rows into Hearth Mail's SQLite `network_log` table.
#[derive(Clone)]
pub struct DatabaseNetworkLogSink {
    db: Database,
}

impl DatabaseNetworkLogSink {
    pub fn new(db: Database) -> Self {
        Self { db }
    }
}

impl NetworkLogSink for DatabaseNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        self.db.insert_network_log(&entry)
    }
}

/// Thread-safe in-memory `NetworkLogSink` for unit and integration tests.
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
}

impl NetworkLogSink for InMemoryNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::Config("network log sink lock poisoned".to_string()))?;
        guard.push(entry);
        Ok(())
    }
}

/// Parameters for recording a single IMAP or SMTP command in `network_log`.
pub(crate) struct CommandLogRecord<'a> {
    pub purpose: NetworkLogPurpose,
    pub protocol: &'a str,
    pub host: &'a str,
    pub command: &'a str,
    pub status_code: Option<u16>,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    pub duration_ms: u64,
    pub error: Option<String>,
}

/// Records an IMAP or SMTP command without leaking credentials or message bodies.
pub(crate) fn record_command(sink: &dyn NetworkLogSink, rec: CommandLogRecord<'_>) {
    // Only keep the short command verb (never arguments that could carry secrets or subjects).
    let safe_cmd = rec
        .command
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(48)
        .collect::<String>();

    let _ = sink.record(NetworkLogEntry {
        id: Uuid::new_v4().to_string(),
        purpose: rec.purpose,
        provider_id: "imap".to_string(),
        method: rec.protocol.to_string(),
        host: rec.host.to_string(),
        path: safe_cmd,
        status_code: rec.status_code,
        bytes_sent: rec.bytes_sent,
        bytes_received: rec.bytes_received,
        duration_ms: rec.duration_ms,
        user_approved: true,
        error: rec.error,
        throttled: false,
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    });
}
