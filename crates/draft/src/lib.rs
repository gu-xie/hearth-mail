//! Phase 1F crate for OpenAI-compatible AI drafting (`DraftProvider` + `DraftRouter`).
//!
//! HARD RULE #1: Drafting only generates reply text for review and has ZERO send capability.
//! HARD RULE #2: API keys come exclusively from `SecretStore`; never hardcode or log secrets/email content.
//! HARD RULE #3: Every outbound HTTP call records a `NetworkLogEntry` with `purpose = NetworkLogPurpose::Draft`.

pub mod network_log;
pub mod provider;
pub mod router;

pub use network_log::{
    sqlite_network_log_sink, InMemoryNetworkLogSink, NetworkLogSink, SqliteNetworkLogSink,
};
pub use provider::{
    privacy_badge_for_url, ChatMessage, OffDraftProvider, OpenAiCompatibleDraftProvider,
};
pub use router::{
    AllowCloudFallbackApprover, CloudFallbackApprover, DenyCloudFallbackApprover, DraftRouter,
};
