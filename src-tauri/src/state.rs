use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use hearth_core::{
    load_or_default_config, save_config, AppConfig, Database, KeychainSecretStore, SecretStore,
};

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub secrets: Arc<dyn SecretStore>,
    pub config_path: PathBuf,
    pub config: Arc<RwLock<AppConfig>>,
}

impl AppState {
    pub fn new(
        db: Database,
        secrets: Arc<dyn SecretStore>,
        config_path: PathBuf,
    ) -> hearth_core::Result<Self> {
        let initial_config = load_or_default_config(&config_path)?;
        Ok(Self {
            db,
            secrets,
            config_path,
            config: Arc::new(RwLock::new(initial_config)),
        })
    }

    pub fn in_memory_for_test(secrets: Arc<dyn SecretStore>, config_path: PathBuf) -> Self {
        let db = Database::open_in_memory().expect("in-memory sqlite db");
        Self {
            db,
            secrets,
            config_path,
            config: Arc::new(RwLock::new(AppConfig::default())),
        }
    }

    pub fn default_keychain() -> Arc<dyn SecretStore> {
        Arc::new(KeychainSecretStore::default())
    }

    pub fn read_config(&self) -> Result<AppConfig, String> {
        self.config
            .read()
            .map(|guard| guard.clone())
            .map_err(|_| "config lock poisoned".to_string())
    }

    pub fn update_config(&self, next: AppConfig) -> Result<AppConfig, String> {
        save_config(&self.config_path, &next).map_err(|e| e.to_string())?;
        let mut guard = self
            .config
            .write()
            .map_err(|_| "config lock poisoned".to_string())?;
        *guard = next.clone();
        Ok(next)
    }
}
