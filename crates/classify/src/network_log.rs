use std::sync::{Arc, Mutex};

use hearth_core::{
    classify_endpoint_privacy, Database, HearthError, NetworkLogEntry, PrivacyBadge, Result,
};

/// Computes the `PrivacyBadge` strictly from a provider endpoint URL.
///
/// Delegates directly to `hearth_core::privacy::classify_endpoint_privacy` so
/// privacy scope, `leaves_device`, and `is_cloud` are never user-chosen.
pub fn privacy_badge_for_url(base_url: &str) -> Result<PrivacyBadge> {
    classify_endpoint_privacy(base_url)
}

/// Sink for recording every remote classifier HTTP call to `network_log`.
pub trait NetworkLogSink: Send + Sync {
    fn record(&self, entry: NetworkLogEntry) -> Result<()>;
}

/// Production SQLite `network_log` sink backed by `hearth_core::Database`.
#[derive(Clone)]
pub struct DatabaseNetworkLogSink {
    db: Database,
}

impl DatabaseNetworkLogSink {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn database(&self) -> &Database {
        &self.db
    }
}

impl NetworkLogSink for DatabaseNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        self.db.insert_network_log(&entry)
    }
}

/// Thread-safe in-memory `network_log` sink for unit tests and inspection.
#[derive(Debug, Default, Clone)]
pub struct InMemoryNetworkLogSink {
    entries: Arc<Mutex<Vec<NetworkLogEntry>>>,
}

impl InMemoryNetworkLogSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn entries(&self) -> Result<Vec<NetworkLogEntry>> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::Config("network log sink lock poisoned".to_string()))?;
        Ok(guard.clone())
    }

    pub fn clear(&self) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::Config("network log sink lock poisoned".to_string()))?;
        guard.clear();
        Ok(())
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

/// No-op sink for standalone provider construction when no logger is attached.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopNetworkLogSink;

impl NetworkLogSink for NoopNetworkLogSink {
    fn record(&self, _entry: NetworkLogEntry) -> Result<()> {
        Ok(())
    }
}
