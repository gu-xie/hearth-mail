use serde::{Deserialize, Serialize};
use thiserror::Error;

pub type Result<T> = std::result::Result<T, HearthError>;

/// Structured error category surfaced to sync scheduler, op queue, preflight, and UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderErrorKind {
    RateLimited,
    AuthDeadToken,
    Timeout,
    Network,
    Other,
}

#[derive(Debug, Error)]
pub enum HearthError {
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),

    #[error("configuration error: {0}")]
    Config(String),

    #[error("serialization error: {0}")]
    Serialization(String),

    #[error("invalid URL or endpoint: {0}")]
    InvalidUrl(String),

    #[error("secret store error: {0}")]
    SecretStore(String),

    #[error("provider error ({provider}): {message}")]
    Provider { provider: String, message: String },

    #[error("authentication required ({provider}): {message}")]
    AuthRequired { provider: String, message: String },

    #[error("rate limited ({provider}, retry after {retry_after_secs}s): {message}")]
    RateLimited {
        provider: String,
        retry_after_secs: u64,
        message: String,
    },

    #[error("authentication expired or revoked ({provider}): {reason}")]
    AuthDeadToken { provider: String, reason: String },

    #[error("request timed out ({provider}): {message}")]
    Timeout { provider: String, message: String },

    #[error("network error ({provider}): {message}")]
    Network { provider: String, message: String },

    #[error("not found: {0}")]
    NotFound(String),

    #[error("permission or user approval required: {0}")]
    ApprovalRequired(String),

    #[error("explicit user send confirmation required")]
    ExplicitSendConfirmationRequired,

    #[error("Message encoded size ({encoded_bytes} bytes) exceeds the 25 MB limit ({limit_bytes} bytes)")]
    MessageTooLarge {
        encoded_bytes: usize,
        limit_bytes: usize,
    },

    #[error("unsupported operation: {0}")]
    Unsupported(String),

    #[error("not implemented: {0}")]
    NotImplemented(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl HearthError {
    pub fn provider_error_kind(&self) -> ProviderErrorKind {
        match self {
            Self::RateLimited { .. } => ProviderErrorKind::RateLimited,
            Self::AuthDeadToken { .. } | Self::AuthRequired { .. } => {
                ProviderErrorKind::AuthDeadToken
            }
            Self::Timeout { .. } => ProviderErrorKind::Timeout,
            Self::Network { .. } => ProviderErrorKind::Network,
            _ => ProviderErrorKind::Other,
        }
    }

    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::RateLimited {
                retry_after_secs, ..
            } => Some(*retry_after_secs),
            _ => None,
        }
    }

    pub fn is_auth_dead_token(&self) -> bool {
        matches!(self, Self::AuthDeadToken { .. } | Self::AuthRequired { .. })
    }

    pub fn is_rate_limited(&self) -> bool {
        matches!(self, Self::RateLimited { .. })
    }
}
