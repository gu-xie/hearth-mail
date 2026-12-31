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
    ServiceUnavailable,
    Other,
}

impl ProviderErrorKind {
    /// Returns `true` when this error kind is transient and should be retried silently in the
    /// background with exponential backoff instead of requiring immediate user action.
    pub fn is_transient(self) -> bool {
        matches!(
            self,
            Self::RateLimited | Self::Timeout | Self::Network | Self::ServiceUnavailable
        )
    }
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

    #[error("service unavailable ({provider}, HTTP {status}): {message}")]
    ServiceUnavailable {
        provider: String,
        status: u16,
        message: String,
    },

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
            Self::ServiceUnavailable { .. } => ProviderErrorKind::ServiceUnavailable,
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

    pub fn is_service_unavailable(&self) -> bool {
        matches!(self, Self::ServiceUnavailable { .. })
    }

    /// Returns `true` for transient errors (rate limit, timeout, network drop, HTTP 408/5xx,
    /// or transient OS keychain lock/unavailable errors) that should be retried silently in the
    /// background without requiring immediate user action or dropping local pending mutations.
    pub fn is_transient(&self) -> bool {
        match self {
            Self::RateLimited { .. }
            | Self::Timeout { .. }
            | Self::Network { .. }
            | Self::ServiceUnavailable { .. } => true,
            Self::SecretStore(msg) => is_transient_secret_store_error(msg),
            _ => false,
        }
    }
}

fn is_transient_secret_store_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("missing")
        || lower.contains("cannot be empty")
        || lower.contains("nul character")
        || lower.contains("exceeds maximum length")
        || lower.contains("not utf-8")
    {
        return false;
    }
    lower.contains("keychain")
        || lower.contains("credential")
        || lower.contains("locked")
        || lower.contains("unavailable")
        || lower.contains("interaction not allowed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_transient_classification_and_serde_roundtrip() {
        assert_eq!(
            serde_json::to_string(&ProviderErrorKind::ServiceUnavailable).unwrap(),
            "\"service_unavailable\""
        );
        assert!(ProviderErrorKind::RateLimited.is_transient());
        assert!(ProviderErrorKind::Timeout.is_transient());
        assert!(ProviderErrorKind::Network.is_transient());
        assert!(ProviderErrorKind::ServiceUnavailable.is_transient());
        assert!(!ProviderErrorKind::AuthDeadToken.is_transient());
        assert!(!ProviderErrorKind::Other.is_transient());

        let svc = HearthError::ServiceUnavailable {
            provider: "gmail".to_string(),
            status: 503,
            message: "Backend Error".to_string(),
        };
        assert_eq!(svc.provider_error_kind(), ProviderErrorKind::ServiceUnavailable);
        assert!(svc.is_transient());
        assert!(svc.is_service_unavailable());
        assert!(!svc.is_auth_dead_token());

        let locked = HearthError::SecretStore(
            "keychain get failed for 'hearth.gmail.acc-1.tokens': User interaction is not allowed"
                .to_string(),
        );
        assert!(locked.is_transient());
        assert!(!locked.is_auth_dead_token());

        let missing =
            HearthError::SecretStore("missing stored Google OAuth tokens in SecretStore".into());
        assert!(!missing.is_transient());
    }
}
