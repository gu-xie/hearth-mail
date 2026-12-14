//! Phase 1B stub crate for Hearth Mail operation queue, optimistic actions, undo, and offline retry.
//!
//! HARD RULE #1: `op_queue` MUST NEVER enqueue or execute email send operations.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use hearth_core::{Database, OpKind, OpStatus, Operation, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueSummary {
    pub pending: usize,
    pub in_flight: usize,
    pub failed: usize,
}

#[derive(Clone)]
pub struct OpQueueService {
    db: Database,
}

impl OpQueueService {
    pub fn new(db: Database) -> Self {
        Self { db }
    }

    pub fn db(&self) -> &Database {
        &self.db
    }

    /// Creates a pending non-sending operation value (Phase 1B will persist and dispatch it).
    pub fn build_operation(
        account_id: impl Into<String>,
        thread_id: impl Into<String>,
        message_id: Option<String>,
        kind: OpKind,
        payload_json: Option<Value>,
    ) -> Operation {
        let now = Utc::now();
        Operation {
            id: Uuid::new_v4().to_string(),
            account_id: account_id.into(),
            thread_id: thread_id.into(),
            message_id,
            kind,
            payload_json,
            status: OpStatus::Pending,
            attempts: 0,
            max_attempts: 5,
            last_error: None,
            undo_of_op_id: None,
            available_at: now,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn summary(&self) -> Result<QueueSummary> {
        Ok(QueueSummary {
            pending: 0,
            in_flight: 0,
            failed: 0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_pending_non_sending_operation() {
        let db = Database::open_in_memory().unwrap();
        let service = OpQueueService::new(db);
        let op = OpQueueService::build_operation("acc-1", "thr-1", None, OpKind::Archive, None);
        assert_eq!(op.kind, OpKind::Archive);
        assert_eq!(op.status, OpStatus::Pending);
        assert_eq!(service.summary().unwrap().pending, 0);
    }
}
