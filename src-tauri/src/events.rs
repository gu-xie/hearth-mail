use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use hearth_core::{AppConfig, NetworkLogEntry, OpStatus, ProviderHealth};

pub const EVENT_SYNC_PROGRESS: &str = "hearth://sync-progress";
pub const EVENT_THREAD_UPDATED: &str = "hearth://thread-updated";
pub const EVENT_OP_STATUS: &str = "hearth://op-status";
pub const EVENT_NETWORK_LOGGED: &str = "hearth://network-logged";
pub const EVENT_PROVIDER_HEALTH: &str = "hearth://provider-health";
pub const EVENT_CONFIG_UPDATED: &str = "hearth://config-updated";
/// Payload: [`crate::updater::UpdateCheckResult`], emitted after every update check.
pub const EVENT_UPDATE_STATUS: &str = "hearth://update-status";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncProgressEvent {
    pub account_id: String,
    pub phase: String,
    pub processed: usize,
    pub total: Option<usize>,
    pub done: bool,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadUpdatedEvent {
    pub account_id: String,
    pub thread_id: String,
    pub category_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpStatusEvent {
    pub op_id: String,
    pub account_id: String,
    pub thread_id: String,
    pub status: OpStatus,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkLoggedEvent {
    pub entry: NetworkLogEntry,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderHealthEvent {
    pub health: ProviderHealth,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigUpdatedEvent {
    pub config: AppConfig,
}
