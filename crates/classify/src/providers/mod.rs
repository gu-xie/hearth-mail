mod common;
pub mod gemini_decision;
pub mod jev;
pub mod jev_compatible;
pub mod logprob;
pub mod off;
pub mod openai_decision;

use std::sync::Arc;

use hearth_core::{
    ClassifierProfile, ClassifierProfileKind, DecisionProvider, HearthError, Result, SecretStore,
};
use reqwest::Client;

use crate::network_log::NetworkLogSink;

pub use common::label_criterion_description;
pub use gemini_decision::{
    GeminiDecisionProvider, DEFAULT_GEMINI_DECISIONS_PATH, DEFAULT_GEMINI_KEYCHAIN_ITEM,
    DEFAULT_GEMINI_MODELS_PATH,
};
pub use jev::{
    JevProvider, DEFAULT_JEV_DECIDE_PATH, DEFAULT_JEV_HEALTH_PATH, DEFAULT_JEV_KEYCHAIN_ITEM,
    DEFAULT_JEV_MODEL, DEFAULT_JEV_SYSTEMONE_PATH,
};
pub use jev_compatible::{
    JevCompatibleProvider, DEFAULT_JEV_COMPATIBLE_HEALTH_PATH, DEFAULT_JEV_COMPATIBLE_MODEL,
    DEFAULT_JEV_COMPATIBLE_PATH,
};
pub use logprob::LogprobProvider;
pub use off::{OffDecisionProvider, OffProvider};
pub use openai_decision::{
    OpenAiDecisionProvider, DEFAULT_OPENAI_DECISIONS_PATH, DEFAULT_OPENAI_KEYCHAIN_ITEM,
    DEFAULT_OPENAI_MODELS_PATH,
};

/// Builds a concrete `DecisionProvider` from a `ClassifierProfile`.
pub fn build_provider(
    profile_id: &str,
    profile: &ClassifierProfile,
    secret_store: Arc<dyn SecretStore>,
    network_log: Arc<dyn NetworkLogSink>,
    client: Client,
) -> Result<Arc<dyn DecisionProvider>> {
    match profile.kind {
        ClassifierProfileKind::Jev => {
            let provider = JevProvider::with_client(
                profile_id,
                profile.base_url.clone(),
                profile.model.clone(),
                profile.keychain_item.clone(),
                secret_store,
                network_log,
                client,
            )?;
            Ok(Arc::new(provider))
        }
        ClassifierProfileKind::JevCompatible => {
            let base_url = profile.base_url.as_deref().ok_or_else(|| {
                HearthError::Config(format!(
                    "classifier profile '{profile_id}' (jev_compatible) requires base_url"
                ))
            })?;
            let provider = JevCompatibleProvider::with_client(
                profile_id,
                base_url,
                profile.model.clone(),
                profile.keychain_item.clone(),
                secret_store,
                network_log,
                client,
            )?;
            Ok(Arc::new(provider))
        }
        ClassifierProfileKind::GeminiDecision => {
            let provider = GeminiDecisionProvider::with_client(
                profile_id,
                profile.base_url.clone(),
                profile.model.clone(),
                profile.keychain_item.clone(),
                secret_store,
                network_log,
                client,
            )?;
            Ok(Arc::new(provider))
        }
        ClassifierProfileKind::OpenaiDecision => {
            let provider = OpenAiDecisionProvider::with_client(
                profile_id,
                profile.base_url.clone(),
                profile.model.clone(),
                profile.keychain_item.clone(),
                secret_store,
                network_log,
                client,
            )?;
            Ok(Arc::new(provider))
        }
        ClassifierProfileKind::Off => Ok(Arc::new(OffProvider::with_id(profile_id))),
        ClassifierProfileKind::Logprob => Ok(Arc::new(LogprobProvider::new(
            profile_id,
            profile.base_url.as_deref(),
        ))),
    }
}
