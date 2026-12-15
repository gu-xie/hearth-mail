use thiserror::Error;

pub type Result<T> = std::result::Result<T, HearthError>;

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

    #[error("not found: {0}")]
    NotFound(String),

    #[error("permission or user approval required: {0}")]
    ApprovalRequired(String),

    #[error("explicit user send confirmation required")]
    ExplicitSendConfirmationRequired,

    #[error("unsupported operation: {0}")]
    Unsupported(String),

    #[error("not implemented: {0}")]
    NotImplemented(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}
