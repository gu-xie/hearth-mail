use hearth_core::HearthError;
use thiserror::Error;

pub type ClassifyResult<T> = std::result::Result<T, ClassifyError>;

/// Errors produced by `ClassifierRouter` orchestration and privacy/approval guards.
#[derive(Debug, Error)]
pub enum ClassifyError {
    /// Cloud fallback requires explicit user approval before sending email text externally.
    #[error("cloud fallback approval required for profile '{profile_id}' (host '{host}')")]
    CloudFallbackApprovalRequired { profile_id: String, host: String },

    /// `privacy.local_only_mode = true` prevented a cloud request before any network call.
    #[error("local-only mode blocks cloud profile '{profile_id}' (host '{host}')")]
    LocalOnlyModeBlocked { profile_id: String, host: String },

    /// A cloud profile cannot send any mail text without a non-empty API key in `SecretStore`.
    #[error("cloud profile '{profile_id}' (host '{host}') requires an API key before any mail text can leave this device")]
    CloudApiKeyRequired { profile_id: String, host: String },

    /// Provider execution exceeded `classifier.timeout_ms`.
    #[error("classifier profile '{profile_id}' timed out after {timeout_ms}ms")]
    Timeout { profile_id: String, timeout_ms: u64 },

    /// Underlying `hearth_core::HearthError` from config, secret store, or provider calls.
    #[error(transparent)]
    Core(#[from] HearthError),
}

impl From<ClassifyError> for HearthError {
    fn from(err: ClassifyError) -> Self {
        match err {
            ClassifyError::CloudFallbackApprovalRequired { profile_id, host } => {
                HearthError::ApprovalRequired(format!(
                    "cloud fallback approval required for profile '{profile_id}' (host '{host}')"
                ))
            }
            ClassifyError::LocalOnlyModeBlocked { profile_id, host } => {
                HearthError::ApprovalRequired(format!(
                    "local-only mode blocks cloud profile '{profile_id}' (host '{host}')"
                ))
            }
            ClassifyError::CloudApiKeyRequired { profile_id, host } => {
                HearthError::SecretStore(format!(
                    "cloud profile '{profile_id}' (host '{host}') requires an API key before any mail text can leave this device"
                ))
            }
            ClassifyError::Timeout {
                profile_id,
                timeout_ms,
            } => HearthError::Provider {
                provider: profile_id,
                message: format!("request timed out after {timeout_ms}ms"),
            },
            ClassifyError::Core(inner) => inner,
        }
    }
}
